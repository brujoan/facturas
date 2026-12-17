import {PAIRS,normalizeSettings,newPaper,generateSignal,paperTick,closePaper,
  type Settings,type Paper,type Market,type Pair,type Candle,type Signal} from "./engine.ts";

// Same dedicated public verification key used by the existing signed Facturas server bridge.
// Scope "trading-v1" prevents reusing a signed request from another Facturas module.
const PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE6AEjnz13NfMwlAx8+x6qmGQt1SNw
pKCvTK8nmnZvr8cBzQkdHjs7QD0fHG/8de3WCM9HxntHIW4p4RiSviEspQ==
-----END PUBLIC KEY-----`;
const encoder=new TextEncoder();
const symbols:Record<Pair,string>={"BTC/EUR":"XBTEUR","ETH/EUR":"ETHEUR","SOL/EUR":"SOLEUR"};
type Quote={pair:Pair;bid:number;ask:number;updatedAt:number};
type State={
 id:string;generation:string;revision:number;running:boolean;settings:Settings;paper:Paper;
 quote:Quote|null;signal:Signal|null;last_tick_ms:number|null;last_success_ms:number|null;
 last_error:string|null;tick_count:number;updated_at:string;
};
type Action={action?:string;generation?:string;settings?:Partial<Settings>};
class HttpError extends Error{constructor(public status:number,message:string){super(message);}}
function json(value:unknown,status=200){return new Response(JSON.stringify(value),{status,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});}
function b64(s:string){return Uint8Array.from(atob(s),x=>x.charCodeAt(0));}
async function authSigned(req:Request,body:string){
 try{
   const time=req.headers.get("x-sync-timestamp")??"",sig=req.headers.get("x-sync-signature")??"";
   if(!time||!sig||!Number.isFinite(Number(time))||Math.abs(Date.now()-Number(time))>120000)return false;
   const key=await crypto.subtle.importKey("spki",b64(PUBLIC_KEY_PEM.replace(/-----[^-]+-----|\s+/g,"")),{name:"ECDSA",namedCurve:"P-256"},false,["verify"]);
   return await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},key,b64(sig),encoder.encode(`${time}.${req.method}.trading-v1.${body}`));
 }catch{return false;}
}
function serviceKey(){
 const modern=Deno.env.get("SUPABASE_SECRET_KEYS");
 if(modern){const parsed=JSON.parse(modern);if(parsed?.default)return String(parsed.default);}
 const key=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");if(!key)throw new Error("Missing server key");return key;
}
async function db(path:string,options:RequestInit={}){
 const key=serviceKey();
 const r=await fetch(Deno.env.get("SUPABASE_URL")+"/rest/v1/"+path,{...options,signal:AbortSignal.timeout(7000),headers:{
  apikey:key,...(key.startsWith("sb_secret_")?{}:{Authorization:"Bearer "+key}),"Content-Type":"application/json",
  ...(options.headers??{})
 }});
 if(!r.ok)throw new Error("Trading database unavailable ("+r.status+")");
 return await r.json();
}
async function verifyCron(req:Request){
 const time=req.headers.get("x-trading-cron-time")??"",sig=req.headers.get("x-trading-cron-signature")??"";
 if(!/^\d{13}$/.test(time)||! /^[a-f0-9]{64}$/.test(sig)||Math.abs(Date.now()-Number(time))>45000)return false;
 const rows=await db("trading_worker_auth?id=eq.default&select=token_hash");
 const secret=rows?.[0]?.token_hash as string|undefined;
 if(!secret||! /^[a-f0-9]{64}$/.test(secret))return false;
 const hex=(v:string)=>Uint8Array.from(v.match(/../g)??[],x=>parseInt(x,16));
 const key=await crypto.subtle.importKey("raw",hex(secret),{name:"HMAC",hash:"SHA-256"},false,["verify"]);
 return await crypto.subtle.verify("HMAC",key,hex(sig),encoder.encode("trading-tick."+time));
}
async function readState():Promise<State>{
 const rows=await db("trading_paper_session?id=eq.default&select=*");
 if(!rows?.[0])throw new Error("Trading session not provisioned");
 return rows[0] as State;
}
async function patchState(current:State,patch:Partial<State>):Promise<State|null>{
 const rows=await db("trading_paper_session?id=eq.default&revision=eq."+current.revision,{
  method:"PATCH",headers:{Prefer:"return=representation"},body:JSON.stringify({...patch,revision:current.revision+1,updated_at:new Date().toISOString()})
 });
 return rows?.[0]??null;
}
function publicState(state:State){
 return {settings:state.settings,paper:state.paper,running:state.running,generation:state.generation,revision:state.revision,
  quote:state.quote,signal:state.signal,lastTickAt:state.last_tick_ms,lastSuccessAt:state.last_success_ms,
  workerError:state.last_error,tickCount:state.tick_count,updatedAt:state.updated_at};
}
async function getKraken(endpoint:string,pair:Pair){
 const q=new URLSearchParams({pair:symbols[pair]});if(endpoint==="OHLC")q.set("interval","1");
 const r=await fetch("https://api.kraken.com/0/public/"+endpoint+"?"+q,{signal:AbortSignal.timeout(7000),cache:"no-store"});
 if(!r.ok)throw new Error("Market unavailable");
 const data=await r.json();if(data.error?.length||!data.result)throw new Error("Market response error");
 return Object.entries(data.result).find(([key])=>key!=="last")?.[1];
}
async function marketData(pair:Pair):Promise<Market>{
 const [raw,ticker]=await Promise.all([getKraken("OHLC",pair),getKraken("Ticker",pair)]);
 if(!Array.isArray(raw)||!ticker||typeof ticker!=="object")throw new Error("Invalid market response");
 const quote=ticker as {a?:unknown[];b?:unknown[]};
 const ask=Number(quote.a?.[0]),bid=Number(quote.b?.[0]),now=Date.now();
 const candles:Candle[]=raw.slice(0,-1).filter(Array.isArray).map(row=>({time:Number(row[0])*1000,open:Number(row[1]),
  high:Number(row[2]),low:Number(row[3]),close:Number(row[4]),volume:Number(row[6])}))
 .filter(c=>Object.values(c).every(Number.isFinite)&&c.time+60000<=now&&c.open>0&&c.close>0&&c.low>0&&c.high>=c.low&&c.volume>=0)
 .sort((a,b)=>a.time-b.time);
 if(!Number.isFinite(bid)||!Number.isFinite(ask)||bid<=0||ask<bid||candles.length<30||now-candles[candles.length-1].time>180000)
  throw new Error("Stale market");
 return {pair,candles,bid,ask,updatedAt:now};
}
function quoteOf(m:Market):Quote{return {pair:m.pair,bid:m.bid,ask:m.ask,updatedAt:m.updatedAt};}
// Keep a minute-sampled history to reduce repeated writes of nearly identical equity points.
function compactEquity(paper:Paper):Paper{
 const out:Paper["equity"]=[];
 for(const point of paper.equity){if(out.length&&Math.floor(out[out.length-1].time/60000)===Math.floor(point.time/60000))out[out.length-1]=point;else out.push(point);}
 return {...paper,equity:out.slice(-1440)};
}
async function tick(){
 const current=await readState();
 if(!current.running||current.paper.halt)return {ok:true,reason:"paused"};
 const now=Date.now();
 // Cron can overlap on slow requests. Revision CAS is the final authority; this also skips immediate duplicate invocations.
 if(current.last_tick_ms!==null&&now-current.last_tick_ms<10000)return {ok:true,reason:"recent"};
 const settings=normalizeSettings(current.settings);
 let market:Market;
 try{market=await marketData(settings.pair);}
 catch{
   const saved=await patchState(current,{last_tick_ms:now,last_error:"Kraken no ha devuelto una cotización reciente; no se ejecutó ninguna orden.",tick_count:current.tick_count+1});
   return {ok:false,reason:saved?"market_unavailable":"conflict"};
 }
 const last=market.candles[market.candles.length-1].time;
 const signal=current.signal?.trainedThrough===last?current.signal:generateSignal(market.candles,settings);
 const paper=compactEquity(paperTick(current.paper,market,signal,settings));
 const saved=await patchState(current,{paper,quote:quoteOf(market),signal,running:!paper.halt,last_tick_ms:now,last_success_ms:market.updatedAt,last_error:null,tick_count:current.tick_count+1});
 return {ok:true,reason:saved?"processed":"conflict"};
}
async function control(action:Action){
 const name=action.action;
 if(!["start","pause","close","reset"].includes(name??""))throw new HttpError(400,"Acción no válida.");
 let market:Market|null=null;
 for(let attempt=0;attempt<5;attempt++){
   const current=await readState();
   if(!action.generation||action.generation!==current.generation)throw new HttpError(409,"El experimento cambió. Actualiza el panel antes de continuar.");
   const s=normalizeSettings(current.settings);
   let patch:Partial<State>;
   if(name==="start"){
     if(current.paper.halt)throw new HttpError(409,"El experimento está bloqueado por el límite de pérdidas.");
     if(current.running)return current;
     patch={running:true,last_error:null};
   }else if(name==="pause"){
     if(!current.running)return current;
     patch={running:false};
   }else if(name==="reset"){
     if(current.running)throw new HttpError(409,"Pausa el bot antes de reiniciar.");
     const settings=normalizeSettings(action.settings??s);
     patch={settings,paper:newPaper(settings.capital),generation:crypto.randomUUID(),running:false,quote:null,signal:null,last_tick_ms:null,last_success_ms:null,last_error:null,tick_count:0};
   }else{
     if(!current.paper.position){
       if(!current.running)return current;
       patch={running:false};
     }else{
       try{if(!market||market.pair!==s.pair||Date.now()-market.updatedAt>20000)market=await marketData(s.pair);}
       catch{throw new HttpError(503,"No hay cotización fiable para cerrar la posición. Puedes pausar primero.");}
       let paper=closePaper(current.paper,market.bid,market.updatedAt,s,"Cierre manual");
       const peak=Math.max(paper.peak,paper.cash);
       paper=compactEquity({...paper,peak,worstDrawdown:Math.max(paper.worstDrawdown,(peak-paper.cash)/peak*100),
         equity:[...paper.equity,{time:market.updatedAt,value:paper.cash}],
         halt:paper.cash<=paper.initial*(1-s.maxLossPct/100)?"Límite de pérdida alcanzado":paper.halt});
       patch={paper,running:false,quote:quoteOf(market)};
     }
   }
   const saved=await patchState(current,patch);if(saved)return saved;
 }
 throw new HttpError(409,"El bot está actualizando el saldo. Vuelve a intentarlo.");
}
Deno.serve(async(req:Request)=>{
 try{
  if(req.method!=="GET"&&req.method!=="POST")return json({error:"Método no permitido."},405);
  const body=req.method==="POST"?await req.text():"";
  if(body.length>10000)return json({error:"Petición demasiado grande."},413);
  let action:Action={};if(body){try{action=JSON.parse(body);}catch{return json({error:"JSON no válido."},400);}}
  if(req.method==="POST"&&action?.action==="tick"){
    if(!await verifyCron(req))return json({error:"No autorizado."},401);
    return json(await tick());
  }
  if(!await authSigned(req,body))return json({error:"No autorizado."},401);
  if(req.method==="GET")return json(publicState(await readState()));
  return json(publicState(await control(action)));
 }catch(e){
   if(e instanceof HttpError)return json({error:e.message},e.status);
   console.error("Trading worker failed",e instanceof Error?e.message:"unknown");
   return json({error:"Servicio de trading en la nube no disponible."},503);
 }
});

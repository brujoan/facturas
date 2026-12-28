import {isPair,normalizeSettings,newPaper,forecastsForWindows,updateTrials,adjustedPool,type Setup,rankForecasts,paperTick,closePaper,paperValue,referenceTick,madridDay,prepareRotation,rotationBudget,rotationFloor,rotationFinish,screenMarket,eligibleScreen,selectMarkets,selectRotation,observeForecasts,
  type Settings,type Paper,type Market,type Pair,type Candle,type Signal,type Lab,type Quote,type Forecast,type UniverseAsset} from "./engine.ts";

// Same dedicated public verification key used by the existing signed Facturas server bridge.
// Scope "trading-v1" prevents reusing a signed request from another Facturas module.
const PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE6AEjnz13NfMwlAx8+x6qmGQt1SNw
pKCvTK8nmnZvr8cBzQkdHjs7QD0fHG/8de3WCM9HxntHIW4p4RiSviEspQ==
-----END PUBLIC KEY-----`;
const encoder=new TextEncoder();
const symbol=(p:Pair)=>p;
type State={
 id:string;generation:string;revision:number;running:boolean;settings:Settings;paper:Paper;
 quote:Quote|null;signal:Signal|null;lab:Lab|null;last_tick_ms:number|null;last_success_ms:number|null;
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
 const l=state.lab;
 // Internal price buffers and pending observation details stay on the worker.
 const lab=l?{...l,universe:undefined,screen:l.screen?.map(a=>({...a,points:undefined})),
  shortlist:l.shortlist.map(a=>({...a,points:undefined})),exploration:{...l.exploration,equity:l.exploration.equity.slice(-1)},
  observations:l.observations?{...l.observations,latest:l.observations.latest.slice(-12),pendingCount:l.observations.pending.length,pending:[]}:undefined}:null;
 return {settings:normalizeSettings(state.settings),paper:state.paper,lab,running:state.running,generation:state.generation,revision:state.revision,
  quote:state.quote,signal:state.signal,lastTickAt:state.last_tick_ms,lastSuccessAt:state.last_success_ms,
  workerError:state.last_error,tickCount:state.tick_count,updatedAt:state.updated_at};
}
async function kraken(endpoint:string,params:Record<string,string>={}):Promise<Record<string,any>>{
 const r=await fetch("https://api.kraken.com/0/public/"+endpoint+"?"+new URLSearchParams({assetVersion:"1",...params}),{signal:AbortSignal.timeout(6000),cache:"no-store"});
 if(!r.ok)throw new Error("Market unavailable");
 const data=await r.json();if(data.error?.length||!data.result)throw new Error("Market response error");
 return data.result;
}
function parseQuote(pair:Pair,ticker:any):Quote|null{
 const ask=Number(ticker?.a?.[0]),bid=Number(ticker?.b?.[0]);
 return Number.isFinite(bid)&&Number.isFinite(ask)&&bid>0&&ask>=bid?{pair,bid,ask,updatedAt:Date.now()}:null;
}
async function marketData(pair:Pair,q?:Quote,key=symbol(pair)):Promise<Market>{
 const [data,ticker]=await Promise.all([kraken("OHLC",{pair:key,interval:"1"}),q?Promise.resolve(null):kraken("Ticker",{pair:key})]);
 const raw=Object.entries(data).find(([k])=>k!=="last")?.[1];
 const quote=q??parseQuote(pair,Object.values(ticker??{})[0]);
 if(!Array.isArray(raw)||!quote)throw new Error("Invalid market response");
 const now=Date.now();
 const candles:Candle[]=raw.slice(0,-1).filter(Array.isArray).map(row=>({time:Number(row[0])*1000,open:Number(row[1]),
  high:Number(row[2]),low:Number(row[3]),close:Number(row[4]),volume:Number(row[6])}))
 .filter(c=>Object.values(c).every(Number.isFinite)&&c.time+60000<=now&&c.open>0&&c.close>0&&c.low>0&&c.high>=c.low&&c.volume>=0)
 .sort((a,b)=>a.time-b.time);
 if(candles.length<30||now-candles[candles.length-1].time>180000)throw new Error("Stale market");
 return {...quote,candles};
}
function quoteOf(m:Quote):Quote{return {pair:m.pair,bid:m.bid,ask:m.ask,updatedAt:m.updatedAt};}
const excluded=new Set(["EUR","USD","USDT","USDC","DAI","PYUSD","USDE","USDG","USDS","TUSD","FDUSD","EURT","EURC","EURS","EUROP","GBP","CAD","CHF","JPY","AUD","XAU","XAG","PAXG","XAUT"]);
const spreadOf=(q:Quote)=>(q.ask-q.bid)/((q.ask+q.bid)/2)*100;
async function discover(s:Settings):Promise<{universe:UniverseAsset[];universeCount:number;eligibleCount:number}>{
 if(s.marketMode==="single")return {universe:[{pair:s.pair,symbol:symbol(s.pair),volumeEur:0,spreadPct:0,minEur:0}],universeCount:1,eligibleCount:1};
 const [pairs,tickers]=await Promise.all([kraken("AssetPairs",{country_code:"ES",aclass_base:"currency"}),kraken("Ticker")]);
 const assets:UniverseAsset[]=[];
 let count=0;
 for(const [key,v] of Object.entries(pairs)){
  const pair=String(v?.wsname??"").replace(/^XBT\//,"BTC/");
  if(!isPair(pair)||v.status!=="online"||excluded.has(pair.split("/")[0]))continue;
  count++;
  const t=tickers[key]??tickers[v.altname],q=parseQuote(pair,t);
  if(!q)continue;
  const volume=Number(t?.v?.[1])*Number(t?.p?.[1]),spread=spreadOf(q);
  const orderMin=Number(v.ordermin??0),costMin=Number(v.costmin??0),minEur=Math.max(costMin,orderMin*q.ask);
  const range=(Number(t?.h?.[1])-Number(t?.l?.[1]))/q.ask;
  if(!Number.isFinite(volume)||volume<100000||!Number.isFinite(minEur)||minEur>s.orderSize/(1+s.feePct/100)||!Number.isFinite(range))continue;
  assets.push({pair,symbol:key,volumeEur:volume,spreadPct:spread,minEur,orderMin,costMin,range24Pct:Math.max(0,range*100)});
 }
 if(!assets.length)throw new Error("No eligible markets");
 // Retain every liquid, affordable market. Current spread is rechecked in every minute screen.
 return {universe:assets,universeCount:count,eligibleCount:assets.length};
}
async function quotesFor(assets:{pair:Pair;symbol:string}[]):Promise<Record<string,Quote>>{
 const unique=[...new Map(assets.map(a=>[a.pair,a])).values()];
 if(!unique.length)return {};
 const tickers=unique.length>60?await kraken("Ticker"):await kraken("Ticker",{pair:unique.map(a=>a.symbol).join(",")});
 const quotes:Record<string,Quote>={};
 // The single-pair response may use Kraken's legacy key rather than the input name.
 for(const a of unique){const t=tickers[a.symbol]??tickers[symbol(a.pair)]??tickers[a.pair]??(unique.length===1?Object.values(tickers)[0]:undefined);const q=parseQuote(a.pair,t);if(q)quotes[a.pair]=q;}
 return quotes;
}
// Keep a minute-sampled history to reduce repeated writes of nearly identical equity points.
function compactEquity(paper:Paper):Paper{
 const out:Paper["equity"]=[];
 for(const point of paper.equity){if(out.length&&Math.floor(out[out.length-1].time/60000)===Math.floor(point.time/60000))out[out.length-1]=point;else out.push(point);}
 return {...paper,equity:out.slice(-1440)};
}
function freshLab(s:Settings):Lab{return {universeCount:0,eligibleCount:0,shortlist:[],broadAt:0,scanAt:0,forecasts:[],quotes:{},exploration:newPaper(s.capital),reference:null,daily:null,scanErrors:0};}
const emptySignal:Signal={probability:null,samples:0,positiveRate:0,trainedThrough:null};
function advance(p:Paper,q:Quote|undefined,f:Forecast|undefined,s:Settings,explore=false,riskFloor?:number):Paper{
 if(!q||p.halt&&!p.position)return p;
 const chosen={...s,pair:q.pair,horizon:f?.horizon??s.horizon};
 const sig:Signal=f?{probability:f.probabilityNet,samples:f.samples,positiveRate:f.probabilityUp,trainedThrough:f.trainedThrough}:emptySignal;
 const candle=f?.trainedThrough??Math.floor(q.updatedAt/60000)*60000-60000;
 const market:Market={...q,candles:[{time:candle,open:q.bid,high:q.bid,low:q.bid,close:q.bid,volume:0}]};
 return compactEquity(paperTick(p,market,sig,chosen,Boolean(f),explore,riskFloor));
}
async function tick(){
 const current=await readState();
 if(!current.running)return {ok:true,reason:"paused"};
 const now=Date.now();
 if(current.last_tick_ms!==null&&now-current.last_tick_ms<10000)return {ok:true,reason:"recent"};
 const settings=normalizeSettings(current.settings);
 let lab:Lab=current.lab??freshLab(settings);
  const rotation=prepareRotation(lab.rotation,settings,now);
 const daily=lab.daily?.day===madridDay(now)?lab.daily:{day:madridDay(now),main:paperValue(current.paper),explore:paperValue(lab.exploration),reference:lab.reference?.value??null};
 try{
  if(!lab.universe?.length||now-lab.broadAt>600000){
   try{lab={...lab,...await discover(settings),broadAt:now};}catch(e){if(!lab.universe?.length)throw e;}
  }
  const scan=Math.floor(now/60000)!==Math.floor(lab.scanAt/60000)||!lab.screen?.length;
  const assets=[...(scan||!lab.shortlist.length?lab.universe!:lab.shortlist)];
  // Obtain quotes for maturing hypothetical observations even if a pair left the latest shortlist.
  for(const o of lab.observations?.pending??[])if(o.due<=now&&!assets.some(a=>a.pair===o.pair)){
    assets.push({pair:o.pair,symbol:symbol(o.pair),volumeEur:0,spreadPct:0,minEur:0});
  }
  for(const pair of [current.paper.position?.pair,lab.exploration.position?.pair,rotation.paper.position?.pair,lab.reference?.pair]){
   if(pair&&!assets.some(a=>a.pair===pair)){
    // Retrieve the exact quote separately, avoiding a symbol mismatch in a batch.
    try{const data=await kraken("Ticker",{pair:symbol(pair)});const q=parseQuote(pair,Object.values(data)[0]);
    if(q)lab={...lab,quotes:{...lab.quotes,[pair]:q}};}catch{/* Skip this position until its own reliable quote is available. */}
   }
  }
  for(const t of lab.trials??[]){
   const o=t.sample;
   if(o&&o.updatedAt+t.h*60000<=now&&!assets.some(a=>a.pair===o.pair))
    assets.push({pair:o.pair,symbol:symbol(o.pair),volumeEur:0,spreadPct:0,minEur:0});
  }
  const batch=await quotesFor(assets);
  const quotes={...lab.quotes,...batch};
  if(!Object.keys(batch).length)throw new Error("No fresh quotes");
  const isFresh=(q:Quote|undefined)=>q&&q.updatedAt>=now-1000&&Date.now()-q.updatedAt<25000;
  let rows:Setup[]=[];
  let candidates=lab.forecasts,scanAt=lab.scanAt,scanErrors=lab.scanErrors;
  let screen=lab.screen??[],analysedAt=lab.analysedAt??{},shortlist=lab.shortlist;
  if(scan){
   screen=screenMarket(lab.universe!,batch,screen,Date.now(),settings);
   const qualified=eligibleScreen(screen,settings);
   shortlist=selectMarkets(qualified,analysedAt,settings.scanLimit);
   lab={...lab,eligibleCount:qualified.length,screenAt:now};

   const results=await Promise.allSettled(shortlist.map(async a=>{
    const q=batch[a.pair];if(!q) return null;
    return forecastsForWindows(await marketData(a.pair,q,a.symbol),settings,a.volumeEur);
   }));
   rows=results.flatMap(r=>r.status==="fulfilled"&&r.value?r.value:[]);
   candidates=rankForecasts(rows.filter(f=>f.horizon===settings.horizon));
   analysedAt={...analysedAt,...Object.fromEntries(candidates.map(a=>[a.pair,now]))};
   scanAt=now;scanErrors=shortlist.length-candidates.length;
  }
  const freshForecasts=scan&&now-lab.broadAt<=600000?candidates.filter(f=>isFresh(quotes[f.pair])&&f.spreadPct<=Math.max(.15,settings.historicalSpreadPct*2)): [];
  const best=freshForecasts.find(f=>f.netPct>0&&f.probabilityNet>=settings.threshold/100);
  const explore=freshForecasts.filter(f=>f.netPct>0).sort((a,b)=>b.grossPct-a.grossPct||b.probabilityUp-a.probabilityUp)[0];
  const get=(pair:Pair|undefined)=>pair&&isFresh(quotes[pair])?quotes[pair]:undefined;
  const fallbackPair=shortlist.find(a=>get(a.pair))?.pair??Object.values(batch)[0]?.pair;
  const paper=advance(current.paper,get(current.paper.position?.pair??best?.pair??fallbackPair),current.paper.position?undefined:best,settings);
  const exploration=advance(lab.exploration,get(lab.exploration.position?.pair??explore?.pair??fallbackPair),lab.exploration.position?undefined:explore,settings,true);
  // Rotation requires positive expected net return without the predictive account probability threshold.
  // Fees are unchanged; daily pauses retain all P/L and clear only at the next Madrid day.
  const usable=rows.filter(f=>now-lab.broadAt<=600000&&isFresh(quotes[f.pair])&&f.spreadPct<=Math.max(.15,settings.historicalSpreadPct*2)&&Date.now()-f.trainedThrough<=180000);
  const trials=updateTrials(lab.trials,scan?usable:null,quotes,Date.now(),settings);
  const pool=adjustedPool(usable,trials);
  const rotationLead=scan?pool[0]??null:lab.rotationLead;
  const pick=selectRotation(pool,shortlist,rotation.paper,settings,now);
  const rotateCandidate=pick?.forecast;
  const budget=pick?.budget??rotationBudget(rotation.paper,settings);
  const rotated=advance(rotation.paper,get(rotation.paper.position?.pair??rotateCandidate?.pair??fallbackPair),
    rotation.paper.position||rotation.paper.halt?undefined:rotateCandidate,{...settings,orderSize:budget},true,rotationFloor(rotation,settings));
  const nextRotation=rotationFinish(rotation,rotated,settings);
  const decision=rotated.position?"Posición abierta":nextRotation.paper.halt??(rotation.paper.position?"Posición cerrada. Esperando el próximo análisis.":!scan?lab.decision:
   now-lab.broadAt>600000?"Esperando actualizar la lista de mercados.":!pool.length?"Sin cotizaciones aptas para entrar.":
   !pool.some(f=>f.netPct>0)?"Ninguna previsión supera los costes.":
   !pick?"Los candidatos superan el presupuesto o están en pausa.":"Esperando una vela nueva.");
  const rotationSelection=!rotation.paper.position&&rotated.position&&pick?{pair:pick.forecast.pair,budget:rotated.position.budget,netPct:pick.forecast.netPct,grossPct:pick.forecast.grossPct,at:now}:lab.rotationSelection??null;
  const observations=observeForecasts(lab.observations,scan?freshForecasts:[],quotes,Date.now(),settings);
  const referencePair=lab.reference?.pair??[...lab.universe!].sort((a,b)=>b.volumeEur-a.volumeEur)[0]?.pair;
  const referenceQuote=get(referencePair);
  const reference=referenceQuote?referenceTick(lab.reference,referenceQuote,settings):lab.reference;
  const lead=candidates[0];
  const display=get(paper.position?.pair??lead?.pair??shortlist[0]?.pair)??current.quote;
  const signal=lead?{probability:lead.probabilityNet,samples:lead.samples,positiveRate:lead.probabilityUp,trainedThrough:lead.trainedThrough}:null;
  // Keep the previous day's closing sampled value as the next opening baseline; the first day starts with the experiment's observed balance.
  lab={...lab,trials,rotationLead,decision,rotation:nextRotation,rotationSelection,screen,shortlist,analysedAt,observations,forecasts:candidates,scanAt,scanErrors,quotes:Object.fromEntries(Object.entries(quotes).filter(([k,q])=>Date.now()-q.updatedAt<120000)),exploration,reference,daily:{...daily,reference:daily.reference??settings.capital}};
  const saved=await patchState(current,{settings,paper,lab,quote:display?quoteOf(display):null,signal,last_tick_ms:now,last_success_ms:Date.now(),last_error:null,tick_count:current.tick_count+1});
  return {ok:true,reason:saved?"processed":"conflict"};
 }catch(e){
  console.warn("Market scan unavailable",e instanceof Error?e.message:"unknown");
  const saved=await patchState(current,{last_tick_ms:now,last_error:"Kraken no ha devuelto cotizaciones recientes suficientes; no se ejecutó ninguna orden.",tick_count:current.tick_count+1});
  return {ok:false,reason:saved?"market_unavailable":"conflict"};
 }
}
async function control(action:Action){
 const name=action.action;
 if(!["start","pause","close","reset"].includes(name??""))throw new HttpError(400,"Acción no válida.");
 for(let attempt=0;attempt<5;attempt++){
   const current=await readState();
   if(!action.generation||action.generation!==current.generation)throw new HttpError(409,"El experimento cambió. Actualiza el panel antes de continuar.");
   const s=normalizeSettings(current.settings);
   let patch:Partial<State>;
   if(name==="start"){

     if(current.running)return current;
     patch={running:true,last_error:null};
   }else if(name==="pause"){
     if(!current.running)return current;
     patch={running:false};
   }else if(name==="reset"){
     if(current.running)throw new HttpError(409,"Pausa el bot antes de reiniciar.");
     const settings=normalizeSettings(action.settings??s);
     patch={settings,paper:newPaper(settings.capital),lab:null,generation:crypto.randomUUID(),running:false,quote:null,signal:null,last_tick_ms:null,last_success_ms:null,last_error:null,tick_count:0};
   }else{
     let paper=current.paper,lab=current.lab;
     const liquidate=async (p:Paper,riskFloor=p.initial*(1-s.maxLossPct/100))=>{
      if(!p.position)return p;
      const pair=p.position.pair;
      const t=await kraken("Ticker",{pair:symbol(pair)}),q=parseQuote(pair,Object.values(t)[0]);
      if(!q)throw new Error("No quote");
      const closed=closePaper(p,q.bid,q.updatedAt,s,"Cierre manual");
      return compactEquity({...closed,equity:[...closed.equity,{time:q.updatedAt,value:closed.cash}],
       halt:closed.cash<=riskFloor?"Límite de pérdida alcanzado":closed.halt});
     };
     try{paper=await liquidate(paper);if(lab){lab={...lab,exploration:await liquidate(lab.exploration)};if(lab.rotation){const r=lab.rotation;lab={...lab,rotation:rotationFinish(r,await liquidate(r.paper,rotationFloor(r,s)),s)};}}}
     catch{throw new HttpError(503,"No hay cotización fiable para cerrar todas las posiciones. Puedes pausar primero.");}
     patch={paper,lab,running:false};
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

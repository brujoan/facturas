import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, createHmac, generateKeyPairSync, sign } from "node:crypto";
import ts from "typescript";
import { DEFAULT_SETTINGS, newPaper } from "../lib/trading.ts";

// In-process worker test: fake database and market, generated test key, never real credentials.
const {publicKey,privateKey}=generateKeyPairSync("ec",{namedCurve:"prime256v1"});
const publicPem=publicKey.export({type:"spki",format:"pem"});
const cronToken="a".repeat(64), tokenHash=createHash("sha256").update(cronToken).digest("hex");
let state={id:"default",generation:"test-generation",revision:0,running:false,settings:DEFAULT_SETTINGS,
  paper:newPaper(100),quote:null,signal:null,last_tick_ms:null,last_success_ms:null,last_error:null,tick_count:0,updated_at:new Date().toISOString()};
let handler,marketCalls=0,conflict=false;
globalThis.Deno={env:{get:key=>key==="SUPABASE_URL"?"https://trading-test.invalid":key==="SUPABASE_SERVICE_ROLE_KEY"?"test-server-key":undefined},serve(fn){handler=fn;}};
const now=Math.floor(Date.now()/60000)*60000;
const raw=Array.from({length:721},(_,i)=>{const price=100+Math.sin(i/9)*3;return [(now-(720-i)*60000)/1000,price,price+.1,price-.1,price,price,2,10];});
const oldFetch=globalThis.fetch;
globalThis.fetch=async (input,opts={})=>{
 const u=new URL(String(input));
 if(u.hostname==="trading-test.invalid"){
  if(u.pathname.endsWith("/trading_worker_auth"))return Response.json([{token_hash:tokenHash}]);
  if(u.pathname.endsWith("/trading_paper_session")){
   if(opts.method==="PATCH"){
    if(conflict){conflict=false;state={...state,revision:state.revision+1,running:false};return Response.json([]);}
    if(u.searchParams.get("revision")!=="eq."+state.revision)return Response.json([]);
    state={...state,...JSON.parse(opts.body)};return Response.json([state]);
   }
   return Response.json([state]);
  }
 }
 if(u.hostname==="api.kraken.com"){marketCalls++;return Response.json(u.pathname.endsWith("/OHLC")?{error:[],result:{TEST:raw,last:0}}:{error:[],result:{TEST:{a:["100.05"],b:["100"]}}});}
 throw Error("Unexpected request "+u.origin);
};
const source=readFileSync(new URL("../supabase/functions/facturas-trading/index.ts",import.meta.url),"utf8")
 .replace(/const PUBLIC_KEY_PEM = `[\s\S]*?`;/,`const PUBLIC_KEY_PEM = ${JSON.stringify(publicPem)};`)
 .replace('"./engine.ts"',JSON.stringify(new URL("../supabase/functions/facturas-trading/engine.ts",import.meta.url).href));
const compiled=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
await import("data:text/javascript;base64,"+Buffer.from(compiled).toString("base64"));
const endpoint="https://trading-test.invalid/function";
function signed(action){
 const method=action?"POST":"GET",body=action?JSON.stringify(action):"",time=String(Date.now());
 const sig=sign("sha256",Buffer.from(`${time}.${method}.trading-v1.${body}`),{key:privateKey,dsaEncoding:"ieee-p1363"}).toString("base64");
 return new Request(endpoint,{method,headers:{"x-sync-timestamp":time,"x-sync-signature":sig},...(action?{body}:{})});
}
const tick=()=>{const time=String(Date.now()),signature=createHmac("sha256",Buffer.from(tokenHash,"hex")).update("trading-tick."+time).digest("hex");
 return handler(new Request(endpoint,{method:"POST",headers:{"x-trading-cron-time":time,"x-trading-cron-signature":signature},body:'{"action":"tick"}'}));};
const action=(name,generation=state.generation,extra={})=>handler(signed({action:name,generation,...extra}));
try{
 assert.equal((await handler(new Request(endpoint))).status,401);
 assert.equal((await handler(new Request(endpoint,{method:"POST",body:'{"action":"tick"}'}))).status,401);
 assert.equal((await handler(signed())).status,200);
 assert.equal((await (await tick()).json()).reason,"paused");
 assert.equal(marketCalls,0);
 assert.equal((await action("start")).status,200);
 assert.equal(state.running,true);
 assert.equal((await (await tick()).json()).reason,"processed");
 assert.equal(state.tick_count,1);
 assert.ok(state.last_success_ms);
 assert.equal(state.quote.pair,"BTC/EUR");
 assert.equal((await (await tick()).json()).reason,"recent");
 assert.equal((await action("reset")).status,409);
 assert.equal((await action("pause")).status,200);
 assert.equal(state.running,false);
 const calls=marketCalls;
 assert.equal((await (await tick()).json()).reason,"paused");
 assert.equal(marketCalls,calls);
 const prior=state.generation;
 assert.equal((await action("reset",prior,{settings:{...DEFAULT_SETTINGS,capital:150}})).status,200);
 assert.equal(state.paper.cash,150);
 assert.notEqual(state.generation,prior);
 assert.equal((await action("start",prior)).status,409);
 await action("start");
 conflict=true;
 assert.equal((await (await tick()).json()).reason,"conflict");
 assert.equal(state.running,false);
 assert.equal(state.tick_count,0);
 console.log("Trading cloud worker checks OK");
}finally{globalThis.fetch=oldFetch;delete globalThis.Deno;}

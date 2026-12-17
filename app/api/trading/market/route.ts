import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/auth";
import { PAIRS, type Market, type Pair, type Candle } from "@/lib/trading";

export const dynamic = "force-dynamic";
const symbols: Record<Pair,string> = {"BTC/EUR":"XBTEUR","ETH/EUR":"ETHEUR","SOL/EUR":"SOLEUR"};
type KrakenResponse = { error?: string[]; result?: Record<string,unknown> };
async function getKraken(endpoint:string,pair:Pair) {
  const query=new URLSearchParams({pair:symbols[pair]});
  if(endpoint==="OHLC")query.set("interval","1");
  const response=await fetch("https://api.kraken.com/0/public/"+endpoint+"?"+query,{cache:"no-store",signal:AbortSignal.timeout(9000)});
  if(!response.ok)throw new Error("Mercado no disponible");
  const data=await response.json() as KrakenResponse;
  if(data.error?.length || !data.result)throw new Error("Respuesta de mercado no disponible");
  return Object.entries(data.result).find(([key])=>key!=="last")?.[1];
}
export async function GET(request:Request) {
  const store=await cookies();
  if(!verifySessionToken(store.get(SESSION_COOKIE)?.value))return NextResponse.json({error:"Sesión caducada."},{status:401});
  const pair=new URL(request.url).searchParams.get("pair") as Pair;
  if(!PAIRS.includes(pair))return NextResponse.json({error:"Par no válido."},{status:400});
  try {
    const [raw,ticker]=await Promise.all([getKraken("OHLC",pair),getKraken("Ticker",pair)]);
    if(!Array.isArray(raw) || !ticker || typeof ticker!=="object")throw new Error("Datos incompletos");
    const quote=ticker as {a?:unknown[];b?:unknown[]};
    const ask=Number(quote.a?.[0]),bid=Number(quote.b?.[0]);
    const now=Date.now();
    const candles:Candle[]=raw.slice(0,-1).filter(Array.isArray).map(row=>({
      time:Number(row[0])*1000,open:Number(row[1]),high:Number(row[2]),low:Number(row[3]),close:Number(row[4]),volume:Number(row[6])
    })).filter(c=>Object.values(c).every(Number.isFinite) && c.time+60000<=now && c.open>0 && c.close>0 && c.low>0 && c.high>=c.low && c.volume>=0)
      .sort((a,b)=>a.time-b.time);
    if(!Number.isFinite(bid)||!Number.isFinite(ask)||bid<=0||ask<bid || candles.length<30 || now-candles[candles.length-1].time>180000)
      throw new Error("Cotización retrasada o incompleta");
    const market:Market={pair,candles,bid,ask,updatedAt:now};
    return NextResponse.json(market,{headers:{"Cache-Control":"no-store"}});
  }catch{
    return NextResponse.json({error:"No se ha podido obtener una cotización reciente de Kraken. El simulador no ejecutará operaciones."},{status:503,headers:{"Cache-Control":"no-store"}});
  }
}

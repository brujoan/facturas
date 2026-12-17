import {cookies} from "next/headers";
import {NextResponse} from "next/server";
import {sign} from "crypto";
import {SESSION_COOKIE,verifySessionToken} from "@/lib/auth";

export const dynamic="force-dynamic";
async function forward(method:"GET"|"POST",body=""){
  const store=await cookies();
  if(!verifySessionToken(store.get(SESSION_COOKIE)?.value))return NextResponse.json({error:"Sesión caducada."},{status:401});
  const base=process.env.SUPABASE_SYNC_URL,key=process.env.SYNC_SIGNING_PRIVATE_KEY;
  if(!base||!key||process.env.VERCEL_ENV==="preview")return NextResponse.json({error:"El servicio 24/7 solo está disponible en producción."},{status:503});
  try{
    const url=new URL(base);url.pathname=url.pathname.replace(/\/facturas-sync\/?$/,"/facturas-trading");url.search="";url.hash="";
    if(!url.pathname.endsWith("/facturas-trading"))throw new Error("Cloud URL not configured");
    const timestamp=String(Date.now()),signature=sign("sha256",Buffer.from(`${timestamp}.${method}.trading-v1.${body}`),{key,dsaEncoding:"ieee-p1363"}).toString("base64");
    const result=await fetch(url,{method,cache:"no-store",signal:AbortSignal.timeout(15000),headers:{
      "Content-Type":"application/json","x-sync-timestamp":timestamp,"x-sync-signature":signature
    },...(method==="POST"?{body}:{})});
    const data=await result.json();
    return NextResponse.json(data,{status:result.status,headers:{"Cache-Control":"no-store"}});
  }catch{return NextResponse.json({error:"No se ha podido contactar con el servicio 24/7."},{status:503});}
}
export async function GET(){return forward("GET");}
export async function POST(request:Request){
  // Cookie auth is same-site; reject cross-origin requests as defense in depth.
  const origin=request.headers.get("origin");
  if(origin&&origin!==new URL(request.url).origin)return NextResponse.json({error:"Origen no autorizado."},{status:403});
  const body=await request.text();
  if(body.length>10000)return NextResponse.json({error:"Petición demasiado grande."},{status:413});
  let action;try{action=JSON.parse(body);}catch{return NextResponse.json({error:"JSON no válido."},{status:400});}
  if(!["start","pause","close","reset"].includes(action?.action))return NextResponse.json({error:"Acción no válida."},{status:400});
  return forward("POST",body);
}

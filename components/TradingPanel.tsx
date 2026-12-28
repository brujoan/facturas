"use client";

import {useEffect,useMemo,useRef,useState} from "react";
import {DEFAULT_SETTINGS,PAIRS,normalizeSettings,liquidationValue,runBacktest,
  paperValue,rotationBudget,eligibleScreen,type Settings,type Paper,type Market,type Signal,type Backtest,type Trade,type Pair,type Lab} from "@/lib/trading";
import "./TradingPanel.css";

const KEY="facturas.trading.paper.v1";
const POLL=15000;
const euro=(n:number)=>n.toLocaleString("es-ES",{style:"currency",currency:"EUR"});
const price=(n:number)=>n.toLocaleString("es-ES",{style:"currency",currency:"EUR",minimumFractionDigits:n===0||n>=1?2:Math.min(14,Math.max(4,Math.ceil(-Math.log10(n))+3)),maximumFractionDigits:n===0||n>=1?2:Math.min(14,Math.max(4,Math.ceil(-Math.log10(n))+3))});
const pct=(n:number)=>n.toLocaleString("es-ES",{maximumFractionDigits:2,minimumFractionDigits:2})+" %";
const stamp=(n:number)=>new Date(n).toLocaleString("es-ES",{day:"2-digit",month:"2-digit",hour:"2-digit",minute:"2-digit"});
const signed=(n:number)=> (n>0?"+":"")+euro(n);
const tone=(n:number)=>n>0?"tr-positive":n<0?"tr-negative":"";
type CloudState={settings:Settings;paper:Paper;running:boolean;generation:string;revision:number;
  lab:Lab|null;quote:{pair:Settings["pair"];bid:number;ask:number;updatedAt:number}|null;signal:Signal|null;
  lastTickAt:number|null;lastSuccessAt:number|null;workerError:string|null;tickCount:number;updatedAt:string};
type CloudAction="start"|"pause"|"close"|"reset";

function Chart({values,label,color="#087d67",money=true,priceChart=false}:{values:number[];label:string;color?:string;money?:boolean;priceChart?:boolean}){
  const [hover,setHover]=useState<number|null>(null);
  if(values.length<2)return <div className="tr-chart-empty">Aún no hay suficientes datos para mostrar el gráfico.</div>;
  const w=680,h=185,left=priceChart?112:70,right=14,top=12,bottom=18,span=w-left-right;
  const min=Math.min(...values),max=Math.max(...values),pad=Math.max((max-min)*.12,Math.abs(max)*.0001,priceChart?1e-14:.001);
  const low=min-pad,high=max+pad;
  const y=(v:number)=>top+(high-v)/(high-low)*(h-top-bottom);
  const x=(i:number)=>left+i/(values.length-1)*span;
  const line=values.map((v,i)=>`${i?"L":"M"}${x(i)} ${y(v)}`).join(" ");
  const active=Math.min(hover??values.length-1,values.length-1);
  const format=(v:number)=>priceChart?price(Math.max(0,v)):money?euro(v):v.toFixed(2);
  return <div className="tr-chart">
    <div className="tr-chart-value"><b>{format(values[active])}</b><span>{hover===null?"Último valor":"Valor seleccionado"}</span></div>
    <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label={label}
      onPointerMove={e=>{const box=e.currentTarget.getBoundingClientRect();setHover(Math.max(0,Math.min(values.length-1,Math.round(((e.clientX-box.left)/box.width*w-left)/span*(values.length-1)))));}}
      onPointerLeave={()=>setHover(null)}>
      {[0,.25,.5,.75,1].map(f=>{const v=high-f*(high-low);return <g key={f}><line x1={left} x2={w-right} y1={y(v)} y2={y(v)} stroke="#e5e7eb" strokeDasharray="3 4"/><text x={left-8} y={y(v)+4} textAnchor="end" fill="#6b7280" fontSize="10">{format(v)}</text></g>;})}
      <path d={`${line} L${x(values.length-1)} ${h-bottom} L${left} ${h-bottom} Z`} fill={color} fillOpacity=".08"/>
      <path d={line} fill="none" stroke={color} strokeWidth="2.1" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke"/>
      <line x1={x(active)} x2={x(active)} y1={top} y2={h-bottom} stroke="#9ca3af" strokeDasharray="3 4"/>
      <circle cx={x(active)} cy={y(values[active])} r="4" fill={color} stroke="white" strokeWidth="2"/>
    </svg>
  </div>;
}
function Metric({label,value,detail,className=""}:{label:string;value:string;detail?:string;className?:string}){
  return <article className="stat-card tr-metric"><span>{label}</span><strong className={className}>{value}</strong>{detail&&<small>{detail}</small>}</article>;
}
function TradeTable({trades,fmt}:{trades:Trade[];fmt:(v:number)=>string}){
  return trades.length?<div className="table-scroll"><table className="data-table tr-table"><thead><tr>
    <th>Par</th><th>Entrada</th><th>Salida</th><th className="right">Importe</th><th className="right">Comisiones</th><th className="right">Resultado</th><th>Salida</th>
  </tr></thead><tbody>{[...trades].reverse().map((t,i)=><tr key={t.entryAt+"-"+i}>
    <td><b>{t.pair}</b><small>{pct(t.probability*100)} prob. neta</small></td>
    <td>{stamp(t.entryAt)}<small>{price(t.entry)}</small></td>
    <td>{stamp(t.exitAt)}<small>{price(t.exit)}</small></td>
    <td className="right">{fmt(t.budget)}</td><td className="right">{fmt(t.entryFee+t.exitFee)}</td>
    <td className={`right ${tone(t.pnl)}`}><b>{fmt(t.pnl)}</b></td><td>{t.reason}</td>
  </tr>)}</tbody></table></div>:<div className="tr-empty">Sin operaciones cerradas.</div>;
}
export default function TradingPanel({active,amountsVisible,onToggleAmounts}:{active:boolean;amountsVisible:boolean;onToggleAmounts:()=>void}){
  const [cloud,setCloud]=useState<CloudState|null>(null);
  const cloudRef=useRef<CloudState|null>(null);
  const [settingsDraft,setSettingsDraft]=useState<Settings>(DEFAULT_SETTINGS);
  const [market,setMarket]=useState<Market|null>(null);
  const [cloudError,setCloudError]=useState("");
  const [marketError,setMarketError]=useState("");
  const [actionError,setActionError]=useState("");
  const [loading,setLoading]=useState(false);
  const [pending,setPending]=useState<CloudAction|null>(null);
  const [refresh,setRefresh]=useState(0);
  const [view,setView]=useState<"live"|"market"|"history"|"backtest"|"settings">("live");
  const [backtest,setBacktest]=useState<Backtest|null>(null);
  const [isVisible,setIsVisible]=useState(true);
  const [legacy,setLegacy]=useState<string|null>(null);
  const [chartPair,setChartPair]=useState<Pair|null>(null);
  const pair=chartPair??cloud?.lab?.forecasts[0]?.pair??cloud?.settings.pair;
  const fmt=(n:number)=>amountsVisible?euro(n):"••••";
  const fmtSigned=(n:number)=>amountsVisible?signed(n):"••••";
  function accept(next:CloudState){
    const old=cloudRef.current;
    if(old&&next.revision<old.revision)return;
    if(!old||old.generation!==next.generation){
      setSettingsDraft(normalizeSettings(next.settings));setBacktest(null);setMarket(null);setChartPair(null);
    }
    cloudRef.current=next;setCloud(next);setCloudError("");
  }
  useEffect(()=>{
    function visibility(){setIsVisible(!document.hidden);}
    visibility();document.addEventListener("visibilitychange",visibility);
    // Previous browser-only experiments are preserved, never silently merged into a cloud account.
    try{setLegacy(localStorage.getItem(KEY));}catch{/* optional backup */}
    return()=>document.removeEventListener("visibilitychange",visibility);
  },[]);
  useEffect(()=>{
    if(!active||!isVisible)return;
    let cancelled=false,busy=false;
    const controller=new AbortController();
    async function read(){
      if(cancelled||busy||document.hidden)return;
      busy=true;setLoading(true);
      try{
        const res=await fetch("/api/trading/state",{cache:"no-store",signal:controller.signal});
        const data=await res.json() as CloudState & {error?:string};
        if(!res.ok)throw new Error(data.error||"Servicio 24/7 no disponible.");
        if(!data.generation||!Number.isFinite(data.revision)||!data.paper||!data.settings)throw new Error("Respuesta de estado incompleta.");
        if(!cancelled)accept(data);
      }catch(e){if(!cancelled)setCloudError(e instanceof Error?e.message:"Error de conexión.");}
      finally{busy=false;if(!cancelled)setLoading(false);}
    }
    void read();
    const id=window.setInterval(()=>void read(),POLL);
    return()=>{cancelled=true;controller.abort();window.clearInterval(id);};
  },[active,isVisible,refresh]);
  useEffect(()=>{
    if(!active||!isVisible||!pair||(view!=="market"&&view!=="backtest"))return;
    let cancelled=false,busy=false;
    const controller=new AbortController();
    async function readMarket(){
      if(cancelled||busy||document.hidden)return;
      busy=true;
      try{
        const res=await fetch("/api/trading/market?pair="+encodeURIComponent(pair!),{cache:"no-store",signal:controller.signal});
        const data=await res.json() as Market & {error?:string};
        if(!res.ok)throw new Error(data.error||"Cotizaciones no disponibles.");
        if(data.pair!==pair||!data.candles?.length||!Number.isFinite(data.bid)||!Number.isFinite(data.ask))throw new Error("Cotización incompleta.");
        if(!cancelled){setMarket(data);setMarketError("");}
      }catch(e){if(!cancelled)setMarketError(e instanceof Error?e.message:"Error de cotización.");}
      finally{busy=false;}
    }
    void readMarket();
    const id=window.setInterval(()=>void readMarket(),30000);
    return()=>{cancelled=true;controller.abort();window.clearInterval(id);};
  },[active,isVisible,pair,view,refresh,cloud?.generation]);
  async function send(action:CloudAction,settings?:Settings){
    const current=cloudRef.current;if(!current||pending)return;
    setPending(action);setActionError("");
    try{
      const response=await fetch("/api/trading/state",{method:"POST",cache:"no-store",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({action,generation:current.generation,...(settings?{settings}:{})})});
      const data=await response.json() as CloudState & {error?:string};
      if(!response.ok)throw new Error(data.error||"El servidor no pudo completar la acción.");
      accept(data);setRefresh(i=>i+1);
    }catch(e){setActionError(e instanceof Error?e.message:"Error de conexión.");setRefresh(i=>i+1);}
    finally{setPending(null);}
  }
  function exportLegacy(){
    if(!legacy)return;
    const url=URL.createObjectURL(new Blob([legacy],{type:"application/json"}));
    const a=document.createElement("a");a.href=url;a.download="trading-simulacion-local-anterior.json";a.click();window.setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  const btTrades=useMemo(()=>backtest?.paper.trades??[],[backtest]);
  const [rotationRange,setRotationRange]=useState(60);
  const [allScreen,setAllScreen]=useState(false);
  const settings=normalizeSettings(cloud?.settings??DEFAULT_SETTINGS);
  const lab=cloud?.lab;
  const rotation=lab?.rotation;
  const screened=eligibleScreen(lab?.screen??[],settings);
  const coverage=screened.filter(a=>Date.now()-(lab?.analysedAt?.[a.pair]??0)<15*60000).length;
  const obs=lab?.observations;
  const rp=rotation?.paper;
  const rv=rp?paperValue(rp):settings.capital;
  const rotationPoints=rp?.equity.filter(p=>p.time>=Date.now()-rotationRange*60000)??[];
  const paper=cloud?.paper;
  const running=cloud?.running??false;
  const signal=cloud?.signal??null;
  const safeMarket=market?.pair===pair?market:null;
  const latest=safeMarket?.candles.slice(-120)??[];
  const dirty=JSON.stringify(settingsDraft)!==JSON.stringify(settings);
  const result=backtest?.paper;
  const workerFresh=Boolean(cloud?.lastTickAt&&Date.now()-cloud.lastTickAt<60000);
  const serverQuote=pair?lab?.quotes[pair]??(cloud?.quote?.pair===pair?cloud.quote:null):null;
  const quote=serverQuote&&(!safeMarket||serverQuote.updatedAt>=safeMarket.updatedAt)?serverQuote:safeMarket;
  const positionQuote=paper?.position?lab?.quotes[paper.position.pair]??(cloud?.quote?.pair===paper.position.pair?cloud.quote:null):null;
  const positionFresh=Boolean(positionQuote&&Date.now()-positionQuote.updatedAt<60000);
  
  const status=running?(cloudError?"Estado remoto sin confirmar":!workerFresh?"Esperando latido del servidor":cloud?.workerError?"Sin cotización · esperando":"Activo 24/7"):"Pausado en servidor";
  const modelLabel=signal?.probability===null?"Datos insuficientes":signal?.probability===undefined?"Sin modelo":!running?"Última señal · bot pausado":!workerFresh||cloud?.workerError?"Sin cotización reciente":signal.probability>=settings.threshold/100&&(lab?.forecasts[0]?.netPct??-1)>0?"Candidata a entrada":"Esperar";
  function apply(reset=false){
    if(running||!paper||pending)return;
    const next=reset?settings:normalizeSettings(settingsDraft);
    const hasData=paper.closedCount||paper.position||paper.equity.length||lab?.exploration.position||lab?.exploration.closedCount||lab?.rotation?.paper.closedCount||lab?.rotation?.paper.position||lab?.reference;
    if(hasData&&!window.confirm("Se borrará el historial virtual y cualquier posición simulada del servidor. ¿Crear un nuevo experimento?"))return;
    void send("reset",next);
  }
  function exportCsv(trades:Trade[],kind:string){
    const header="par;entrada;precio entrada;salida;precio salida;importe EUR;comisiones EUR;resultado EUR;motivo";
    const rows=trades.map(t=>[t.pair,new Date(t.entryAt).toISOString(),t.entry,new Date(t.exitAt).toISOString(),t.exit,t.budget,t.entryFee+t.exitFee,t.pnl,t.reason].join(";"));
    const url=URL.createObjectURL(new Blob(["\ufeff"+[header,...rows].join("\n")],{type:"text/csv;charset=utf-8"}));
    const a=document.createElement("a");a.href=url;a.download="trading-"+kind+".csv";a.click();window.setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  function setNumber(key:keyof Settings,value:string){
    const n=Number(value);
    if(Number.isFinite(n))setSettingsDraft(s=>({...s,[key]:n}));
  }
  if(!cloud||!paper)return <section className="trading-panel"><header className="page-header"><div><h1>Trading IA</h1><p className="muted">Simulación 24/7 en servidor</p></div></header>
    <div className="panel tr-empty">{cloudError||"Conectando con el servicio 24/7…"}<button className="button secondary" disabled={loading} onClick={()=>setRefresh(i=>i+1)}>Reintentar</button></div></section>;
  const portfolioValue=paper.position&&positionQuote&&positionFresh?liquidationValue(paper,positionQuote.bid,settings):paper.position?(paper.equity.at(-1)?.value??paper.cash+paper.position.budget):paper.cash;
  const net=portfolioValue-paper.initial;
  const win=paper.closedCount?paper.wins/paper.closedCount*100:0;
  const leader=lab?.rotationLead;
  const stale=!workerFresh||Boolean(cloud.workerError||cloudError)||!lab?.scanAt||Date.now()-lab.scanAt>120000;
  const decision=!running?"Simulación pausada":stale?"Esperando datos recientes":rp?.halt??(rp?.position?"Posición abierta":lab?.decision??"Esperando un análisis");
  const recent=obs?.latest.slice(-3).reverse()??[];
  const pendingCount=obs?.pendingCount??obs?.pending.length??0;
  return <section className="trading-panel" aria-label="Trading IA">
    <header className="page-header tr-header"><div><h1>Trading IA</h1><p className="muted">Simulación · Kraken EUR · {cloud.lastSuccessAt?new Date(cloud.lastSuccessAt).toLocaleTimeString("es-ES"):"Sin datos"}</p></div>
      <button className="button secondary" onClick={onToggleAmounts}>{amountsVisible?"Ocultar importes":"Mostrar importes"}</button></header>
    <div className="tr-toolbar panel">
      <div className="tr-status"><span className={`tr-dot ${running&&workerFresh&&!cloud.workerError&&!cloudError?"online":""}`}/><div><b>{status}</b><small>{settings.marketMode==="auto"?"Mercado EUR automático":settings.pair} · Cada 15 s</small></div></div>
      <div className="tr-actions"><button className="button secondary" onClick={()=>setRefresh(i=>i+1)} disabled={loading}>Actualizar</button>
        {running?<button className="button tr-stop" disabled={Boolean(pending||cloudError)} onClick={()=>void send("pause")}>{pending==="pause"?"Pausando…":"Pausar bot"}</button>:<button className="button primary" disabled={Boolean(pending||cloudError)} onClick={()=>void send("start")}>{pending==="start"?"Iniciando…":"Iniciar simulación 24/7"}</button>}
        <button className="button secondary" hidden={!(paper.position||lab?.exploration.position||rp?.position)} disabled={Boolean(pending||cloudError)} onClick={()=>void send("close")}>{pending==="close"?"Cerrando…":"Cerrar posiciones y pausar"}</button></div>
    </div>
    {cloudError&&<div role="alert" className="tr-alert">{cloudError} El servidor puede seguir activo; no se ha confirmado el estado actual.</div>}
    {cloud.workerError&&<div role="alert" className="tr-alert">{cloud.workerError}</div>}
    {(view==="market"||view==="backtest")&&marketError&&<div role="alert" className="tr-alert">Gráfico: {marketError}</div>}
    {actionError&&<div role="alert" className="tr-alert">{actionError}</div>}
    {paper.halt&&<div role="alert" className="tr-alert">Estrategia predictiva bloqueada: {paper.halt}. La exploración tiene su propio límite.</div>}
    <div className="tr-tabs" role="tablist" aria-label="Vistas de trading">
      {([["live","Resumen"],["market","Mercado"],["history","Historial"],["backtest","Pruebas"],["settings","Ajustes"]] as const).map(([id,label])=><button key={id} role="tab" aria-selected={view===id} className={view===id?"selected":""} onClick={()=>{if(id==="backtest"&&pair)setChartPair(pair);setView(id);}}>{label}</button>)}
    </div>
    {view==="live"&&<>
      <article className="panel tr-rotation">

        <div className="tr-section-head"><h2>Rotación · {rp?.position?.horizonMinutes?rp.position.horizonMinutes+" min":"5 min a 4 h"}</h2><span className="muted">{lab?.forecasts.length??0} pares analizados de {lab?.eligibleCount??0} pares aptos</span></div>
        <div className="stats-grid tr-stats">
          <Metric label="Capital virtual" value={fmt(rv)} detail={rp?`Inicial: ${fmt(rp.initial)}`:"Esperando primer ciclo"}/>
          <Metric label="Resultado acumulado" value={fmtSigned(rv-(rp?.initial??settings.capital))} className={amountsVisible?tone(rv-(rp?.initial??settings.capital)):""} detail={rotation&&amountsVisible?`Hoy: ${pct((rv/rotation.dayOpening-1)*100)}`:"—"}/>
          <Metric label="Cerradas" value={String(rp?.closedCount??0)} detail={rp?.position?`+1 abierta · ${rp.position.pair}`:rp?.halt??"Sin posición"}/>
          <Metric label="Comisiones" value={fmt(rp?.totalFees??0)} detail={`${pct(settings.feePct)} por lado`}/>
        </div>
        <div className="tr-section-head"><div><h3>Evolución del capital</h3><p className="muted">Saldo tras costes de salida</p></div><div className="tr-range">{[15,60,360,1440].map(m=><button key={m} className={`button secondary ${rotationRange===m?"tr-range-active":""}`} aria-pressed={rotationRange===m} onClick={()=>setRotationRange(m)}>{m===15?"15 min":m===60?"1 h":m===360?"6 h":"24 h"}</button>)}</div></div>
        {amountsVisible?<Chart values={rotationPoints.map(p=>p.value)} label="Capital virtual de rotación"/>:<div className="tr-chart-empty">Importes ocultos</div>}
        {rotationPoints.length>1&&<div className="tr-range-dates"><span>{stamp(rotationPoints[0].time)}</span><span>{stamp(rotationPoints.at(-1)!.time)}</span></div>}

        <div className="tr-now" role="status"><div><small>Decisión de rotación</small><b>{decision}</b>
        {rp?.position&&<span>{rp.position.pair} · {fmt(rp.position.budget)} · salida prevista {stamp(rp.position.entryAt+(rp.position.horizonMinutes??settings.horizon)*60000)}</span>}
        </div><div><small>Mejor previsión neta ajustada</small><b>{leader&&!stale?leader.pair+" · "+leader.horizon+" min · "+pct(leader.netPct):"—"}</b>
        <button className="tr-asset" onClick={()=>setView("market")}>Ver mercado</button></div></div>
      </article>
      <article className="panel tr-brief"><div className="tr-section-head"><h2>Comparativa de plazos</h2><span className="muted">Simulación · sin efecto en el saldo</span></div>
        <div className="table-scroll"><table className="data-table tr-table"><thead><tr><th>Plazo</th><th>Mejor par ahora</th><th>Neto previsto ajustado</th><th>Casos cerrados</th><th>Media al {pct(settings.feePct)}</th><th>Media al 0,25 %</th></tr></thead>
        <tbody>{lab?.trials?.map(t=><tr key={t.h}><td><b>{t.h===240?"4 h":t.h+" min"}</b></td><td>{!stale&&t.lead?t.lead.pair:"—"}</td><td className={tone(!stale?t.lead?.adjusted??0:0)}>{!stale&&t.lead?pct(t.lead.adjusted):"—"}</td><td>{t.count}</td><td className={tone(t.sum)}>{t.count?pct(t.sum/t.count):"—"}</td><td className={tone(t.cheapSum)}>{t.count?pct(t.cheapSum/t.count):"—"}</td></tr>)}</tbody></table></div>
        <details><summary>Cómo se mide cada plazo</summary><p>Se sigue un candidato por plazo hasta el vencimiento, incluso con previsión negativa. Las dos medias usan precios de Kraken y distintas comisiones por lado. No incluyen salidas anticipadas. La rotación solo compra con previsión ajustada positiva.</p>
        <p>Tras 20 casos por plazo, se descuenta el exceso de optimismo observado, hasta 0,75 puntos porcentuales. La ruptura exige superar los máximos de 20 velas con al menos el doble del volumen medio.</p>
        {lab?.trials?.map(t=><p key={t.h}><b>{t.h} min</b> · {t.wins} rentables · {t.expired} caducados · {t.breaks??0} rupturas evaluadas {t.breaks?"("+pct((t.breakSum??0)/t.breaks)+" de media)":""} · {t.sample?"Siguiendo "+t.sample.pair+" hasta "+stamp(t.sample.updatedAt+t.h*60000):"Sin muestra abierta"}</p>)}</details>
      </article>
      <article className="panel tr-brief"><div className="tr-section-head"><h2>Últimas previsiones · {settings.horizon} min</h2><span className="muted">{pendingCount} pendientes</span></div>
      {recent.length?<div className="tr-mini">{recent.map(r=><div key={r.pair+r.at}><b>{r.pair}</b><small>{stamp(r.at)}</small><span>Previsto {pct(r.predictedNet)}</span><strong className={tone(r.netPct)}>Observado {pct(r.netPct)}</strong></div>)}</div>:<p className="muted">Esperando las primeras cotizaciones de salida.</p>}
      <p className="muted">Resultados hipotéticos tras costes. El saldo solo cambia con las operaciones simuladas.</p></article>
      <article className="panel tr-brief"><div className="tr-section-head"><h2>Últimos cierres de rotación</h2><button className="tr-asset" onClick={()=>setView("history")}>Ver historial</button></div>
      <div className="tr-mini">{rp?.trades.slice(-3).reverse().map(t=><div key={t.entryAt}><b>{t.pair}</b><small>{stamp(t.exitAt)}</small><span>{t.reason}</span><strong className={amountsVisible?tone(t.pnl):""}>{fmtSigned(t.pnl)}</strong></div>)}</div>
      {!rp?.trades.length&&<p className="muted">Sin cierres de rotación.</p>}</article>
    </>}
    {view==="market"&&<div className="stack">
      <article className="panel tr-scan"><div className="tr-section-head"><div><h2>Explorador · {settings.horizon} min</h2><p className="muted">Kraken spot EUR · comparación de todo el universo elegible cada minuto · análisis OHLC por prioridad y rotación</p></div><span className="tr-quote-state">{lab?.scanAt?stamp(lab.scanAt):"Esperando primer análisis"}</span></div>
        <div className="tr-scan-summary"><span><b>{lab?.universeCount??0}</b> mercados detectados</span><span><b>{lab?.screen?.length??0}</b> con cotización en el último barrido</span><span><b>{lab?.eligibleCount??0}</b> aptos ahora</span><span><b>{coverage}</b> consultados en 15 min</span><span><b>{lab?.forecasts.length??0}</b> previsiones nuevas</span><span><b>{lab?.scanErrors??0}</b> sin datos suficientes</span></div>
        {lab?.forecasts.length?<div className="table-scroll"><table className="data-table tr-table"><thead><tr><th>Activo</th><th className="right">Subida bruta est.</th><th className="right">Resultado neto est.</th><th className="right">Prob. subida</th><th className="right">Prob. beneficio</th><th className="right">Spread</th><th>Señal</th></tr></thead><tbody>{lab.forecasts.map(f=><tr key={f.pair}><td><button className="tr-asset" onClick={()=>{if(f.pair!==pair)setMarket(null);setChartPair(f.pair);setBacktest(null);}}>{f.pair}</button></td><td className={`right ${tone(f.grossPct)}`}>{pct(f.grossPct)}</td><td className={`right ${tone(f.netPct)}`}><b>{pct(f.netPct)}</b></td><td className="right">{pct(f.probabilityUp*100)}</td><td className="right">{pct(f.probabilityNet*100)}</td><td className="right">{pct(f.spreadPct)}</td><td>{Date.now()-f.updatedAt>120000?"Antigua":f.netPct>0&&f.probabilityNet>=settings.threshold/100?"Candidata":"Esperar"}</td></tr>)}</tbody></table></div>:<div className="tr-empty">Esperando las primeras previsiones válidas.</div>}
        <p className="tr-note">Estimaciones estadísticas de {settings.horizon} min. La mitad de las plazas del análisis se asigna a movimientos recientes y la otra mitad a los pares menos consultados. No se reserva una plaza para BTC. El resultado neto descuenta comisiones, spread y deslizamiento.</p>
        <div className="tr-section-head"><div><h3>Radar de todo el mercado elegible</h3><p className="muted">Cambios observados en el precio medio, no previsiones de rentabilidad.</p></div><button className="button secondary" onClick={()=>setAllScreen(v=>!v)}>{allScreen?"Ver primeros 10":`Ver los ${screened.length} activos`}</button></div>
        {screened.length?<div className="table-scroll tr-screen-table"><table className="data-table tr-table"><thead><tr><th>Activo</th><th className="right">1 min</th><th className="right">5 min</th><th className="right">15 min</th><th className="right">Rango 5 min</th><th className="right">Spread</th><th>Último análisis</th><th className="right">Casos</th><th className="right">Neto observado medio</th></tr></thead><tbody>{(allScreen?screened:screened.slice(0,10)).map(a=><tr key={a.pair}><td><button className="tr-asset" onClick={()=>{if(a.pair!==pair)setMarket(null);setChartPair(a.pair);setBacktest(null);}}>{a.pair}</button></td>{[a.momentum1,a.momentum5,a.momentum15].map((v,i)=><td key={i} className={`right ${v===null?"":tone(v)}`}>{v===null?"—":pct(v)}</td>)}<td className="right">{pct(a.range5)}</td><td className="right">{pct(a.spreadPct)}</td><td>{lab?.analysedAt?.[a.pair]?stamp(lab.analysedAt[a.pair]):"Pendiente"}</td><td className="right">{obs?.byPair[a.pair]?.count??0}</td><td className={`right ${tone(obs?.byPair[a.pair]?.netSum??0)}`}>{obs?.byPair[a.pair]?.count?pct(obs.byPair[a.pair].netSum/obs.byPair[a.pair].count):"—"}</td></tr>)}</tbody></table></div>:<div className="tr-empty">Esperando el barrido de precios. Los movimientos se completan con muestras nuevas.</div>}
      </article>
      <div className="tr-main-grid">
        <article className="panel tr-market"><div className="tr-section-head"><div><h2>{pair??settings.pair}</h2><p className="muted">Últimas dos horas · velas completas de 1 minuto</p></div><span className="tr-quote-state">{safeMarket?`Kraken · ${stamp(safeMarket.updatedAt)}`:"Sin cotización"}</span></div>
          <Chart values={latest.map(c=>c.close)} label={`Precio de ${pair}`} color="#344c69" priceChart/>
          <div className="tr-quote"><div><span>Compra (ask)</span><b>{quote?price(quote.ask):"—"}</b></div><div><span>Venta (bid)</span><b>{quote?price(quote.bid):"—"}</b></div><div><span>Diferencial</span><b>{quote?pct((quote.ask-quote.bid)/((quote.ask+quote.bid)/2)*100):"—"}</b></div></div></article>
        <article className="panel tr-model"><h2>Modelo · {lab?.forecasts[0]?.pair??"—"}</h2><p className="muted">Vecinos históricos · horizonte de {settings.horizon} min</p>
          <div className="tr-signal"><span className="tr-label">Probabilidad estimada de subida neta</span><strong>{signal?.probability!=null?pct(signal.probability*100):"—"}</strong>
            <div className="tr-gauge"><div style={{width:`${(signal?.probability??0)*100}%`}}/><i style={{left:`${settings.threshold}%`}}/></div><small>Umbral de entrada: {settings.threshold} %</small></div>
          <div className="tr-decision"><b>{modelLabel}</b><span>{signal?.probability===null?"No hay una previsión válida reciente.":signal?.probability===undefined?"Esperando cotizaciones.":"Estimación estadística no calibrada; una señal necesita expectativa neta positiva."}</span></div>
          <div className="tr-model-facts"><span>Muestras de entrenamiento<b>{signal?.samples??"—"}</b></span><span>Prob. subida bruta estimada<b>{signal?pct(signal.positiveRate*100):"—"}</b></span><span>Último entrenamiento<b>{signal?.trainedThrough?stamp(signal.trainedThrough):"—"}</b></span></div></article>
      </div>
      <article className="panel tr-scan"><div className="tr-section-head"><div><h2>Validación de patrones</h2><p className="muted">Previsiones contrastadas con cotizaciones posteriores al horizonte, sin ejecutar operaciones.</p></div><span className="tr-mode">{pendingCount} pendientes</span></div>
        <div className="stats-grid tr-stats">
          <Metric label="Observaciones evaluadas" value={String(obs?.total.count??0)}/>
          <Metric label="Acierto de dirección" value={obs?.total.count?pct(obs.total.directionCorrect/obs.total.count*100):"—"}/>
          <Metric label="Beneficio neto hipotético" value={obs?.total.count?pct(obs.total.profitable/obs.total.count*100):"—"} detail="Porcentaje de casos rentables"/>
          <Metric label="Retorno neto medio observado" value={obs?.total.count?pct(obs.total.netSum/obs.total.count):"—"} className={obs?.total.count?tone(obs.total.netSum):""}/>
        </div>
        {obs?.latest.length?<div className="table-scroll"><table className="data-table tr-table"><thead><tr><th>Activo</th><th>Hora previsión</th><th className="right">Neto previsto</th><th className="right">Neto observado</th></tr></thead><tbody>{[...obs.latest].reverse().slice(0,12).map((v,i)=><tr key={v.pair+"-"+v.at+"-"+i}><td><b>{v.pair}</b></td><td>{stamp(v.at)}</td><td className={`right ${tone(v.predictedNet)}`}>{pct(v.predictedNet)}</td><td className={`right ${tone(v.netPct)}`}>{pct(v.netPct)}</td></tr>)}</tbody></table></div>:<div className="tr-empty">Las primeras comparaciones se completarán tras {settings.horizon} minutos de cotizaciones válidas.</div>}
        <p className="tr-note">Estos casos pueden solaparse en el tiempo: no son operaciones cerradas ni evidencia de rentabilidad. Las observaciones con cotización ausente no se inventan ({obs?.expired??0} caducadas).</p>
      </article>

    </div>}
    {view==="history"&&<div className="stack">
      <article className="panel"><div className="tr-section-head"><div><h2>Comparativa de estrategias</h2><p className="muted">Experimentos virtuales independientes, no dinero adicional invertido.</p></div><span className="tr-mode">Objetivo diario: {pct(settings.dailyTargetPct)}</span></div>
        <div className="tr-strategies">{([{label:"Predictiva",detail:"Compra solo con expectativa neta positiva",value:portfolioValue,initial:paper.initial,day:lab?.daily?.main,position:paper.position?.pair,halt:paper.halt,closed:paper.closedCount},{label:"Exploración",detail:"Prueba exploratoria original",value:lab?paperValue(lab.exploration):settings.capital,initial:lab?.exploration.initial??settings.capital,day:lab?.daily?.explore,position:lab?.exploration.position?.pair,halt:lab?.exploration.halt,closed:lab?.exploration.closedCount??0},{label:"Rotación",detail:"Muestra continua de entradas pequeñas",value:rv,initial:rp?.initial??settings.capital,day:rotation?.dayOpening,position:rp?.position?.pair,halt:rp?.halt??null,closed:rp?.closedCount??0},{label:"Comprar y mantener",detail:"Referencia histórica pasiva · no influye en la selección",value:lab?.reference?.value??settings.capital,initial:settings.capital,day:lab?.daily?.reference,position:lab?.reference?.pair,halt:null,closed:undefined}]).map(x=><div className="tr-strategy" key={x.label}><b>{x.label}</b><small>{x.detail}</small><strong>{fmt(x.value)}</strong><span className={amountsVisible?tone(x.value-x.initial):""}>{amountsVisible?pct((x.value/x.initial-1)*100):"••••"} acumulado</span><span>Hoy: {x.day&&amountsVisible?pct((x.value/x.day-1)*100):"—"}</span><small>{x.halt?"Límite alcanzado":x.position?`Posición: ${x.position}`:"En efectivo"}{x.closed!==undefined?` · ${x.closed} cerradas`:""}</small></div>)}</div>
        <p className="tr-note">El objetivo del {settings.dailyTargetPct} % es una referencia de seguimiento, no condiciona las compras ni aumenta el riesgo. La exploración puede perder dinero virtual incluso si acierta la dirección. El día se calcula en hora de Madrid desde el primer ciclo disponible.</p>
      </article>
<article className="panel tr-history">        <div className="tr-section-head"><h3>Rotación · últimos 1.000 cierres</h3><button className="button secondary" disabled={!rp?.trades.length||!amountsVisible} onClick={()=>rp&&exportCsv(rp.trades,"rotacion")}>Exportar CSV</button></div>
        <TradeTable trades={rp?.trades??[]} fmt={fmt}/>
      </article>
      {lab?.exploration.halt&&<div role="status" className="tr-alert">Exploración inicial detenida: {lab.exploration.closedCount} operaciones, {fmtSigned(lab.exploration.realized)} de resultado. Datos conservados; la rotación es un experimento separado.</div>}
<details className="panel"><summary>Detalle de la cuenta predictiva</summary>      <div className="stats-grid tr-stats">
        <Metric label="Patrimonio predictivo" value={fmt(portfolioValue)} detail={paper.position&&!positionFresh?"Valor estimado · cotización antigua":`Inicial: ${fmt(paper.initial)}`}/>
        <Metric label="Resultado neto" value={fmtSigned(net)} className={amountsVisible?tone(net):""} detail={amountsVisible?pct(net/paper.initial*100):"••••"}/>
        <Metric label="Operaciones predictivas cerradas" value={String(paper.closedCount)} detail={paper.closedCount?`${pct(win)} rentables`:"Sin operaciones todavía"}/>
        <Metric label="Comisiones simuladas" value={fmt(paper.totalFees)} detail={`Máx. caída: ${amountsVisible?pct(paper.worstDrawdown):"••••"}`}/>
      </div>
      <div className="tr-main-grid tr-lower">
        <article className="panel"><div className="tr-section-head"><div><h2>Evolución del patrimonio</h2><p className="muted">Valor virtual tras costes de liquidación</p></div><span>{fmtSigned(net)}</span></div>
          {amountsVisible?<Chart values={paper.equity.map(p=>p.value)} label="Patrimonio virtual"/>:<div className="tr-chart-empty">Importes ocultos</div>}
          <div className="tr-quote"><div><span>Efectivo</span><b>{fmt(paper.cash)}</b></div><div><span>P/L realizado</span><b className={amountsVisible?tone(paper.realized):""}>{fmtSigned(paper.realized)}</b></div><div><span>Capital en posición</span><b>{fmt(paper.position?.budget??0)}</b></div></div>
        </article>
        <article className="panel"><h2>Posición abierta</h2>{paper.position?<div className="tr-position">
          <div><b>{paper.position.pair}</b><span className="tr-long">COMPRA SPOT</span></div>
          <dl><dt>Entrada</dt><dd>{stamp(paper.position.entryAt)}</dd><dt>Precio ejecutado</dt><dd>{price(paper.position.entry)}</dd><dt>Capital</dt><dd>{fmt(paper.position.budget)}</dd><dt>Resultado estimado</dt><dd className={amountsVisible?tone(portfolioValue-paper.cash-paper.position.budget):""}>{fmtSigned(portfolioValue-paper.cash-paper.position.budget)}</dd><dt>Salida por tiempo</dt><dd>{stamp(paper.position.entryAt+(paper.position.horizonMinutes??settings.horizon)*60000)}</dd></dl>
          </div>:<div className="tr-empty tr-position-empty">Sin posición abierta.<br/>El bot puede mantener como máximo una compra virtual.</div>}
          <small className="muted">Stop loss neto {pct(settings.stopLossPct)} · Take profit neto {pct(settings.takeProfitPct)}.</small></article>
      </div>
</details>      <article className="panel tr-history"><div className="tr-section-head"><div><h2>Historial de operaciones</h2><p className="muted">Estrategia predictiva · Últimas 1.000</p></div><button className="button secondary" disabled={!paper.trades.length||!amountsVisible} onClick={()=>exportCsv(paper.trades,"simulacion")}>Exportar CSV</button></div><TradeTable trades={paper.trades} fmt={fmt}/></article>
      {lab&&<article className="panel tr-history"><div className="tr-section-head"><div><h2>Operaciones exploratorias</h2><p className="muted">{lab.exploration.position?`Compra abierta: ${lab.exploration.position.pair} · ${stamp(lab.exploration.position.entryAt)} · ${fmt(lab.exploration.position.budget)}`:"Sin posición exploratoria abierta"} · Comisiones: {fmt(lab.exploration.totalFees)}</p></div><button className="button secondary" disabled={!lab.exploration.trades.length||!amountsVisible} onClick={()=>exportCsv(lab.exploration.trades,"exploracion")}>Exportar CSV</button></div><TradeTable trades={lab.exploration.trades} fmt={fmt}/></article>}
</div>}    {view==="backtest"&&<div className="stack">
      <article className="panel"><div className="tr-section-head"><div><h2>Prueba histórica</h2><p className="muted">Prueba del modelo logístico anterior sobre el activo del gráfico; no valida el explorador multi-activo.</p></div><button className="button primary" disabled={!safeMarket||safeMarket.candles.length<220} onClick={()=>setBacktest(safeMarket?runBacktest(safeMarket.candles,{...settings,pair:safeMarket.pair}):null)}>Ejecutar backtest</button></div>
        <div className="tr-backtest-info"><span>Par <b>{pair}</b></span><span>Velas disponibles <b>{safeMarket?.candles.length??0}</b></span><span>Comisión por lado <b>{pct(settings.feePct)}</b></span><span>Deslizamiento por lado <b>{pct(settings.slippagePct)}</b></span></div>
        <p className="tr-note">Se reserva el tramo cronológico final para las pruebas. Se reentrena cada 60 velas usando solo resultados ya conocidos. Las entradas y salidas se simulan en el siguiente precio observado, con diferencial histórico estimado de {pct(settings.historicalSpreadPct)}. No usa precios futuros para decidir. No altera tu saldo virtual.</p></article>
      {backtest&&result&&<>
        <div className="stats-grid tr-stats"><Metric label="Resultado histórico neto" value={fmtSigned(result.cash-result.initial)} detail={amountsVisible?pct((result.cash/result.initial-1)*100):"••••"} className={amountsVisible?tone(result.cash-result.initial):""}/>
          <Metric label="Operaciones" value={String(result.closedCount)} detail={result.closedCount?`${pct(result.wins/result.closedCount*100)} rentables`:"No hubo entradas"}/>
          <Metric label="Máxima caída" value={amountsVisible?pct(result.worstDrawdown):"••••"} detail={`Comisiones: ${fmt(result.totalFees)}`}/>
          <Metric label="Comprar y mantener" value={fmtSigned(backtest.baseline)} detail="Mismo capital y costes"/></div>
        <article className="panel"><div className="tr-section-head"><div><h2>Curva histórica</h2><p className="muted">{stamp(backtest.from)} — {stamp(backtest.to)} · {backtest.tested} velas fuera del entrenamiento inicial</p></div></div>
          {amountsVisible?<Chart values={result.equity.map(p=>p.value)} label="Curva del backtest"/>:<div className="tr-chart-empty">Importes ocultos</div>}
          <p className="tr-note">Predicciones evaluables: {backtest.predictions}. Exactitud de clasificación al 50 %: {backtest.predictions?pct(backtest.correct/backtest.predictions*100):"sin muestra"} (no equivale a rentabilidad). Unas pocas horas de historial no validan una estrategia real. No se modelan rellenos parciales ni movimientos dentro de una vela.</p></article>
        <article className="panel tr-history"><div className="tr-section-head"><h2>Operaciones del backtest</h2><button className="button secondary" disabled={!btTrades.length||!amountsVisible} onClick={()=>exportCsv(btTrades,"backtest")}>Exportar CSV</button></div><TradeTable trades={btTrades} fmt={fmt}/></article>
      </>}
    </div>}
    {view==="settings"&&<div className="stack">
    <div className="tr-cloud-info"><span><span className={`tr-dot ${workerFresh&&running&&!cloud.workerError?"online":""}`}/> <b>Servidor independiente</b></span><span>Último ciclo: <b>{cloud.lastTickAt?new Date(cloud.lastTickAt).toLocaleTimeString("es-ES"):"—"}</b></span><span>Ciclos ejecutados: <b>{cloud.tickCount.toLocaleString("es-ES")}</b></span><span>Última cotización válida: <b>{cloud.lastSuccessAt?new Date(cloud.lastSuccessAt).toLocaleTimeString("es-ES"):"—"}</b></span></div>
        <p className="tr-note">Sin activo fijo. Tras una operación con pérdidas, ese par queda 15 min en pausa para la rotación. La rotación exige una previsión neta positiva y ajusta el importe hasta 10 € para cubrir el mínimo del par. Cuenta virtual independiente. Pérdida diaria máxima objetivo: {pct(settings.maxLossPct)} del saldo de apertura; pausa hasta el día siguiente. Límite acumulado: 50 % del capital inicial. Los saltos de precio pueden superar estos límites. El resultado incluye todos los costes.</p>
      <article className="panel"><div className="tr-section-head"><div><h2>Configuración del experimento</h2><p className="muted">Los cambios crean un nuevo historial virtual. Pausa el bot antes de aplicarlos.</p></div></div>
        <div className="tr-form">
          <label>Selección de activos<select value={settingsDraft.marketMode} onChange={e=>setSettingsDraft(s=>({...s,marketMode:e.target.value==="single"?"single":"auto"}))}><option value="auto">Automática · mercado EUR</option><option value="single">Un solo activo</option></select></label>
          <label>Activo fijo<select disabled={settingsDraft.marketMode==="auto"} value={settingsDraft.pair} onChange={e=>setSettingsDraft(s=>({...s,pair:e.target.value as Settings["pair"]}))}>{PAIRS.map(p=><option key={p}>{p}</option>)}</select></label>
          <label>Máx. activos por análisis<input type="number" min="3" max="12" value={settingsDraft.scanLimit} onChange={e=>setNumber("scanLimit",e.target.value)}/></label>
          <label>Objetivo diario (%)<input type="number" min="1" max="100" value={settingsDraft.dailyTargetPct} onChange={e=>setNumber("dailyTargetPct",e.target.value)}/></label>
          <label>Capital inicial (€)<input type="number" min="10" max="10000" value={settingsDraft.capital} onChange={e=>setNumber("capital",e.target.value)}/></label>
          <label>Importe por operación (€)<input type="number" min="5" max={settingsDraft.capital} value={settingsDraft.orderSize} onChange={e=>setNumber("orderSize",e.target.value)}/></label>
          <label>Horizonte de referencia (predictiva y exploración)<select value={settingsDraft.horizon} onChange={e=>setNumber("horizon",e.target.value)}>{[1,3,5,10,15].map(m=><option key={m} value={m}>{m} min</option>)}</select></label>
          <label>Umbral del modelo (%)<input type="number" min="50" max="95" step="1" value={settingsDraft.threshold} onChange={e=>setNumber("threshold",e.target.value)}/></label>
          <label>Comisión por transacción (%)<input type="number" min="0" max="3" step=".01" value={settingsDraft.feePct} onChange={e=>setNumber("feePct",e.target.value)}/></label>
          <label>Deslizamiento por lado (%)<input type="number" min="0" max="2" step=".01" value={settingsDraft.slippagePct} onChange={e=>setNumber("slippagePct",e.target.value)}/></label>
          <label>Diferencial histórico estimado (%)<input type="number" min="0" max="3" step=".01" value={settingsDraft.historicalSpreadPct} onChange={e=>setNumber("historicalSpreadPct",e.target.value)}/></label>
          <label>Stop loss neto (%)<input type="number" min=".2" max="20" step=".1" value={settingsDraft.stopLossPct} onChange={e=>setNumber("stopLossPct",e.target.value)}/></label>
          <label>Take profit neto (%)<input type="number" min=".2" max="20" step=".1" value={settingsDraft.takeProfitPct} onChange={e=>setNumber("takeProfitPct",e.target.value)}/></label>
          <label>Límite de pérdida sobre capital (%)<input type="number" min="1" max="30" step=".5" value={settingsDraft.maxLossPct} onChange={e=>setNumber("maxLossPct",e.target.value)}/></label>
        </div><div className="tr-actions tr-settings-actions"><button className="button secondary" disabled={!dirty} onClick={()=>setSettingsDraft(settings)}>Descartar cambios</button><button className="button primary" disabled={!dirty||running||Boolean(pending||cloudError)} onClick={()=>apply()}>Aplicar y crear experimento</button></div>
        <p className="tr-note">Solo spot virtual, sin apalancamiento ni conexión de órdenes. El límite de pérdida y los stops se comprueban en cada cotización, por lo que un salto de precio puede atravesarlos. Los costes son editables y deben coincidir con el mercado en una futura validación.</p>
      </article>
      <article className="panel"><div className="tr-section-head"><div><h2>Datos del experimento</h2><p className="muted">El saldo y las posiciones se guardan en la nube, por separado de Facturas y Cuentas.</p></div><button className="button tr-stop" disabled={running||Boolean(pending||cloudError)} onClick={()=>apply(true)}>Reiniciar simulación</button></div>
      {legacy&&<div className="tr-note">Se ha conservado una copia del experimento local anterior en este navegador. <button className="button secondary" onClick={exportLegacy}>Descargar copia anterior (JSON)</button></div>}</article>
    </div>}
<footer className="tr-footnote">Solo simulación. Pausar detiene también el seguimiento de posiciones abiertas.</footer>
  </section>;
}

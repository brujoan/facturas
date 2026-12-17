"use client";

import {useEffect,useMemo,useRef,useState} from "react";
import {DEFAULT_SETTINGS,PAIRS,normalizeSettings,newPaper,generateSignal,paperTick,closePaper,liquidationValue,runBacktest,
  type Settings,type Paper,type Market,type Signal,type Backtest,type Trade} from "@/lib/trading";
import "./TradingPanel.css";

const KEY="facturas.trading.paper.v1";
const INITIAL={settings:DEFAULT_SETTINGS,paper:newPaper(DEFAULT_SETTINGS.capital)};
const POLL=15000;
const euro=(n:number)=>n.toLocaleString("es-ES",{style:"currency",currency:"EUR"});
const pct=(n:number)=>n.toLocaleString("es-ES",{maximumFractionDigits:2,minimumFractionDigits:2})+" %";
const stamp=(n:number)=>new Date(n).toLocaleString("es-ES",{day:"2-digit",month:"2-digit",hour:"2-digit",minute:"2-digit"});
const signed=(n:number)=> (n>0?"+":"")+euro(n);
const tone=(n:number)=>n>0?"tr-positive":n<0?"tr-negative":"";
type Experiment={settings:Settings;paper:Paper};

function Chart({values,label,color="#087d67",money=true}:{values:number[];label:string;color?:string;money?:boolean}){
  const [hover,setHover]=useState<number|null>(null);
  if(values.length<2)return <div className="tr-chart-empty">Aún no hay suficientes datos para mostrar el gráfico.</div>;
  const w=680,h=185,left=70,right=14,top=12,bottom=18,span=w-left-right;
  const min=Math.min(...values),max=Math.max(...values),pad=Math.max((max-min)*.12,Math.abs(max)*.0001,.001);
  const low=min-pad,high=max+pad;
  const y=(v:number)=>top+(high-v)/(high-low)*(h-top-bottom);
  const x=(i:number)=>left+i/(values.length-1)*span;
  const line=values.map((v,i)=>`${i?"L":"M"}${x(i)} ${y(v)}`).join(" ");
  const active=Math.min(hover??values.length-1,values.length-1);
  const format=(v:number)=>money?euro(v):v.toFixed(2);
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
    <td><b>{t.pair}</b><small>{pct(t.probability*100)} modelo</small></td>
    <td>{stamp(t.entryAt)}<small>{euro(t.entry)}</small></td>
    <td>{stamp(t.exitAt)}<small>{euro(t.exit)}</small></td>
    <td className="right">{fmt(t.budget)}</td><td className="right">{fmt(t.entryFee+t.exitFee)}</td>
    <td className={`right ${tone(t.pnl)}`}><b>{fmt(t.pnl)}</b></td><td>{t.reason}</td>
  </tr>)}</tbody></table></div>:<div className="tr-empty">No hay operaciones cerradas. El sistema espera una señal válida.</div>;
}
function restore():Experiment{
  try {
    const raw=localStorage.getItem(KEY);
    if(!raw)return INITIAL;
    const parsed=JSON.parse(raw) as Experiment;
    const settings=normalizeSettings(parsed.settings);
    const p=parsed.paper;
    if(!p||!Number.isFinite(p.cash)||p.cash<0||p.initial!==settings.capital||!Number.isFinite(p.realized)||
      !Number.isFinite(p.lastCandle)||!Number.isFinite(p.peak)||!Number.isFinite(p.worstDrawdown)||
      !Array.isArray(p.trades)||!Array.isArray(p.equity)||!Number.isFinite(p.totalFees)||!Number.isFinite(p.closedCount)||!Number.isFinite(p.wins)||
      (p.position&&(p.position.pair!==settings.pair||!Number.isFinite(p.position.quantity)||p.position.quantity<=0||!Number.isFinite(p.position.entryAt)||!Number.isFinite(p.position.budget))))
      return {settings,paper:newPaper(settings.capital)};
    return {settings,paper:p};
  }catch{return INITIAL;}
}
export default function TradingPanel({active,amountsVisible,onToggleAmounts}:{active:boolean;amountsVisible:boolean;onToggleAmounts:()=>void}){
  const [experiment,setExperiment]=useState<Experiment>(INITIAL);
  const expRef=useRef(experiment);
  const [settingsDraft,setSettingsDraft]=useState<Settings>(DEFAULT_SETTINGS);
  const [ready,setReady]=useState(false);
  const [running,setRunning]=useState(false);
  const runningRef=useRef(false);
  const [market,setMarket]=useState<Market|null>(null);
  const [signal,setSignal]=useState<Signal|null>(null);
  const [error,setError]=useState("");
  const [storageError,setStorageError]=useState("");
  const [loading,setLoading]=useState(false);
  const [refresh,setRefresh]=useState(0);
  const [view,setView]=useState<"live"|"backtest"|"settings">("live");
  const [backtest,setBacktest]=useState<Backtest|null>(null);
  const [isVisible,setIsVisible]=useState(true);
  const modelCache=useRef<{time:number;settings:Settings;signal:Signal}|null>(null);
  const {settings,paper}=experiment;
  const fmt=(n:number)=>amountsVisible?euro(n):"••••";
  const fmtSigned=(n:number)=>amountsVisible?signed(n):"••••";
  const changeRunning=(value:boolean)=>{runningRef.current=value;setRunning(value);};
  function save(next:Experiment){
    expRef.current=next;setExperiment(next);
    try{localStorage.setItem(KEY,JSON.stringify(next));setStorageError("");}
    catch{runningRef.current=false;setRunning(false);setStorageError("No se pudo guardar el experimento en este dispositivo. Simulación pausada.");}
  }
  useEffect(()=>{
    const saved=restore();
    expRef.current=saved;setExperiment(saved);setSettingsDraft(saved.settings);setReady(true);
    function visibility(){setIsVisible(!document.hidden);}
    visibility();document.addEventListener("visibilitychange",visibility);
    // A second tab changing the same local experiment pauses this one and reloads the newest ledger.
    function storage(e:StorageEvent){if(e.key===KEY){runningRef.current=false;setRunning(false);const current=restore();expRef.current=current;setExperiment(current);setSettingsDraft(current.settings);setBacktest(null);}}
    window.addEventListener("storage",storage);
    return()=>{document.removeEventListener("visibilitychange",visibility);window.removeEventListener("storage",storage);};
  },[]);
  useEffect(()=>{
    if(!ready||!isVisible||(!active&&!running))return;
    let cancelled=false,busy=false;
    const controller=new AbortController();
    async function tick(){
      if(cancelled||busy||document.hidden)return;
      busy=true;setLoading(true);
      try{
        const res=await fetch("/api/trading/market?pair="+encodeURIComponent(settings.pair),{cache:"no-store",signal:controller.signal});
        const data=await res.json() as Market & {error?:string};
        if(!res.ok)throw new Error(data.error||"No se pudo cargar el mercado.");
        if(cancelled||settings!==expRef.current.settings)return;
        if(data.pair!==settings.pair||!data.candles?.length||!Number.isFinite(data.bid)||!Number.isFinite(data.ask)||Date.now()-data.updatedAt>30000)throw new Error("Cotización obsoleta. No se simularán órdenes.");
        const last=data.candles[data.candles.length-1].time;
        const cache=modelCache.current;
        const nextSignal=cache&&cache.time===last&&cache.settings===settings?cache.signal:generateSignal(data.candles,settings);
        modelCache.current={time:last,settings,signal:nextSignal};
        setMarket(data);setSignal(nextSignal);setError("");
        if(runningRef.current&&!document.hidden){
          const current=expRef.current;
          const nextPaper=paperTick(current.paper,data,nextSignal,settings);
          save({...current,paper:nextPaper});
          if(nextPaper.halt)changeRunning(false);
        }
      }catch(e){
        if(!cancelled){setError(e instanceof Error?e.message:"Error de conexión.");}
      }finally{busy=false;if(!cancelled)setLoading(false);}
    }
    void tick();
    const id=window.setInterval(()=>void tick(),POLL);
    return()=>{cancelled=true;controller.abort();window.clearInterval(id);};
  // Amount visibility and panel navigation must not reset the experiment.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[ready,isVisible,active,running,settings,refresh]);

  const safeMarket=market?.pair===settings.pair?market:null;
  const fresh=Boolean(safeMarket&&!error&&Date.now()-safeMarket.updatedAt<35000);
  const portfolioValue=paper.position&&safeMarket?liquidationValue(paper,safeMarket.bid,settings):paper.position?(paper.equity.at(-1)?.value??paper.cash+paper.position.budget):paper.cash;
  const net=portfolioValue-paper.initial;
  const win=paper.closedCount?paper.wins/paper.closedCount*100:0;
  const latest=safeMarket?.candles.slice(-120)??[];
  const dirty=JSON.stringify(settingsDraft)!==JSON.stringify(settings);
  const result=backtest?.paper;
  const btTrades=useMemo(()=>backtest?.paper.trades??[],[backtest]);
  const status=paper.halt?"Bloqueado":running?(error?"Sin conexión · esperando":!isVisible?"En espera · pestaña oculta":loading&&!safeMarket?"Conectando":"Activo"):"Pausado";
  const modelLabel=signal?.probability===null?"Datos insuficientes":signal?.probability===undefined?"Sin modelo":!fresh?"Sin cotización reciente":signal.probability>=settings.threshold/100?"Señal de entrada":"Esperar";
  function start(){
    if(paper.halt||storageError)return;
    changeRunning(true);setRefresh(i=>i+1);
  }
  function manualClose(){
    if(!safeMarket||!fresh||!paper.position)return;
    changeRunning(false);
    let next=closePaper(paper,safeMarket.bid,safeMarket.updatedAt,settings,"Cierre manual");
    const value=next.cash,peak=Math.max(next.peak,value);
    next={...next,peak,worstDrawdown:Math.max(next.worstDrawdown,(peak-value)/peak*100),
      equity:[...next.equity.filter(point=>point.time!==safeMarket.updatedAt),{time:safeMarket.updatedAt,value}].slice(-1440),
      halt:value<=next.initial*(1-settings.maxLossPct/100)?"Límite de pérdida alcanzado":next.halt};
    save({...experiment,paper:next});
  }
  function apply(reset=false){
    if(running)return;
    const next=reset?settings:normalizeSettings(settingsDraft);
    const hasData=paper.closedCount||paper.position||paper.equity.length;
    if(hasData&&!window.confirm("Se borrará el historial virtual y cualquier posición simulada. ¿Crear un nuevo experimento?"))return;
    changeRunning(false);save({settings:next,paper:newPaper(next.capital)});setSettingsDraft(next);setBacktest(null);setMarket(null);setSignal(null);setError("");modelCache.current=null;setRefresh(i=>i+1);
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
  if(!ready)return <section className="trading-panel"><p>Cargando experimento…</p></section>;
  return <section className="trading-panel" aria-label="Trading IA">
    <header className="page-header tr-header"><div><p className="eyebrow">Laboratorio de inversión</p><h1>Trading IA</h1>
      <p className="muted">Simulación automática con cotizaciones reales de Kraken.</p></div>
      <div className="tr-header-actions"><button className="button secondary" onClick={onToggleAmounts}>{amountsVisible?"Ocultar importes":"Mostrar importes"}</button>
        <span className="tr-mode">SIMULACIÓN · SIN DINERO REAL</span></div></header>
    <div className="tr-toolbar panel">
      <div className="tr-status"><span className={`tr-dot ${running&&!error&&isVisible?"online":""}`}/><div><b>{status}</b><small>{settings.pair} · Velas 1 min · Consulta cada 15 s</small></div></div>
      <div className="tr-actions"><button className="button secondary" onClick={()=>setRefresh(i=>i+1)} disabled={loading}>Actualizar</button>
        {running?<button className="button tr-stop" onClick={()=>changeRunning(false)}>Pausar bot</button>:<button className="button primary" disabled={Boolean(paper.halt||storageError)} onClick={start}>Iniciar simulación</button>}
        <button className="button secondary" disabled={!paper.position||!fresh} onClick={manualClose}>Cerrar posición</button></div>
    </div>
    {error&&<div role="alert" className="tr-alert">{error} Se conservan el saldo y las operaciones; no se ejecutan nuevas compras sin datos válidos.</div>}
    {storageError&&<div role="alert" className="tr-alert">{storageError}</div>}
    {paper.halt&&<div role="alert" className="tr-alert">Bot bloqueado: {paper.halt}. Reinicia el experimento desde Configuración para volver a operar.</div>}
    <div className="tr-tabs" role="tablist" aria-label="Vistas de trading">
      {([["live","Panel"],["backtest","Backtesting"],["settings","Configuración"]] as const).map(([id,label])=><button key={id} role="tab" aria-selected={view===id} className={view===id?"selected":""} onClick={()=>setView(id)}>{label}</button>)}
    </div>
    {view==="live"&&<>
      <div className="stats-grid tr-stats">
        <Metric label="Patrimonio virtual" value={fmt(portfolioValue)} detail={paper.position&&!fresh?"Valor estimado · cotización antigua":`Inicial: ${fmt(paper.initial)}`}/>
        <Metric label="Resultado neto" value={fmtSigned(net)} className={amountsVisible?tone(net):""} detail={amountsVisible?pct(net/paper.initial*100):"••••"}/>
        <Metric label="Operaciones cerradas" value={String(paper.closedCount)} detail={paper.closedCount?`${pct(win)} rentables`:"Sin operaciones todavía"}/>
        <Metric label="Comisiones simuladas" value={fmt(paper.totalFees)} detail={`Máx. caída: ${amountsVisible?pct(paper.worstDrawdown):"••••"}`}/>
      </div>
      <div className="tr-main-grid">
        <article className="panel tr-market"><div className="tr-section-head"><div><h2>{settings.pair}</h2><p className="muted">Últimas dos horas · velas completas de 1 minuto</p></div><span className="tr-quote-state">{safeMarket?`Kraken · ${stamp(safeMarket.updatedAt)}`:"Sin cotización"}</span></div>
          <Chart values={latest.map(c=>c.close)} label={`Precio de ${settings.pair}`} color="#344c69"/>
          <div className="tr-quote"><div><span>Compra (ask)</span><b>{safeMarket?euro(safeMarket.ask):"—"}</b></div><div><span>Venta (bid)</span><b>{safeMarket?euro(safeMarket.bid):"—"}</b></div><div><span>Diferencial</span><b>{safeMarket?pct((safeMarket.ask-safeMarket.bid)/((safeMarket.ask+safeMarket.bid)/2)*100):"—"}</b></div></div></article>
        <article className="panel tr-model"><h2>Motor predictivo</h2><p className="muted">Regresión logística · horizonte de {settings.horizon} min</p>
          <div className="tr-signal"><span className="tr-label">Probabilidad estimada de subida neta</span><strong>{signal?.probability!=null?pct(signal.probability*100):"—"}</strong>
            <div className="tr-gauge"><div style={{width:`${(signal?.probability??0)*100}%`}}/><i style={{left:`${settings.threshold}%`}}/></div><small>Umbral de entrada: {settings.threshold} %</small></div>
          <div className="tr-decision"><b>{modelLabel}</b><span>{signal?.probability===null?"La muestra reciente no contiene suficientes ejemplos de ambas clases tras costes.":signal?.probability===undefined?"Esperando cotizaciones.":"Estimación estadística no calibrada; no garantiza la operación."}</span></div>
          <div className="tr-model-facts"><span>Muestras de entrenamiento<b>{signal?.samples??"—"}</b></span><span>Subidas netas históricas<b>{signal?pct(signal.positiveRate*100):"—"}</b></span><span>Último entrenamiento<b>{signal?.trainedThrough?stamp(signal.trainedThrough):"—"}</b></span></div></article>
      </div>
      <div className="tr-main-grid tr-lower">
        <article className="panel"><div className="tr-section-head"><div><h2>Evolución del patrimonio</h2><p className="muted">Valor virtual tras costes de liquidación</p></div><span>{fmtSigned(net)}</span></div>
          {amountsVisible?<Chart values={paper.equity.map(p=>p.value)} label="Patrimonio virtual"/>:<div className="tr-chart-empty">Importes ocultos</div>}
          <div className="tr-quote"><div><span>Efectivo</span><b>{fmt(paper.cash)}</b></div><div><span>P/L realizado</span><b className={amountsVisible?tone(paper.realized):""}>{fmtSigned(paper.realized)}</b></div><div><span>Capital en posición</span><b>{fmt(paper.position?.budget??0)}</b></div></div>
        </article>
        <article className="panel"><h2>Posición abierta</h2>{paper.position?<div className="tr-position">
          <div><b>{paper.position.pair}</b><span className="tr-long">COMPRA SPOT</span></div>
          <dl><dt>Entrada</dt><dd>{stamp(paper.position.entryAt)}</dd><dt>Precio ejecutado</dt><dd>{euro(paper.position.entry)}</dd><dt>Capital</dt><dd>{fmt(paper.position.budget)}</dd><dt>Resultado estimado</dt><dd className={amountsVisible?tone(portfolioValue-paper.cash-paper.position.budget):""}>{fmtSigned(portfolioValue-paper.cash-paper.position.budget)}</dd><dt>Salida por tiempo</dt><dd>{stamp(paper.position.entryAt+settings.horizon*60000)}</dd></dl>
          </div>:<div className="tr-empty tr-position-empty">Sin posición abierta.<br/>El bot puede mantener como máximo una compra virtual.</div>}
          <small className="muted">Stop loss neto {pct(settings.stopLossPct)} · Take profit neto {pct(settings.takeProfitPct)}.</small></article>
      </div>
      <article className="panel tr-history"><div className="tr-section-head"><div><h2>Historial de operaciones</h2><p className="muted">Solo operaciones simuladas · Últimas 1.000</p></div><button className="button secondary" disabled={!paper.trades.length||!amountsVisible} onClick={()=>exportCsv(paper.trades,"simulacion")}>Exportar CSV</button></div><TradeTable trades={paper.trades} fmt={fmt}/></article>
    </>}
    {view==="backtest"&&<div className="stack">
      <article className="panel"><div className="tr-section-head"><div><h2>Prueba histórica</h2><p className="muted">Validación walk-forward con velas reales disponibles de Kraken.</p></div><button className="button primary" disabled={!safeMarket||safeMarket.candles.length<220} onClick={()=>setBacktest(safeMarket?runBacktest(safeMarket.candles,settings):null)}>Ejecutar backtest</button></div>
        <div className="tr-backtest-info"><span>Par <b>{settings.pair}</b></span><span>Velas disponibles <b>{safeMarket?.candles.length??0}</b></span><span>Comisión por lado <b>{pct(settings.feePct)}</b></span><span>Deslizamiento por lado <b>{pct(settings.slippagePct)}</b></span></div>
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
      <article className="panel"><div className="tr-section-head"><div><h2>Configuración del experimento</h2><p className="muted">Los cambios crean un nuevo historial virtual. Pausa el bot antes de aplicarlos.</p></div></div>
        <div className="tr-form">
          <label>Mercado<select value={settingsDraft.pair} onChange={e=>setSettingsDraft(s=>({...s,pair:e.target.value as Settings["pair"]}))}>{PAIRS.map(p=><option key={p}>{p}</option>)}</select></label>
          <label>Capital inicial (€)<input type="number" min="10" max="10000" value={settingsDraft.capital} onChange={e=>setNumber("capital",e.target.value)}/></label>
          <label>Importe por operación (€)<input type="number" min="5" max={settingsDraft.capital} value={settingsDraft.orderSize} onChange={e=>setNumber("orderSize",e.target.value)}/></label>
          <label>Tiempo máximo y horizonte<select value={settingsDraft.horizon} onChange={e=>setNumber("horizon",e.target.value)}>{[1,3,5,10,15].map(m=><option key={m} value={m}>{m} min</option>)}</select></label>
          <label>Umbral del modelo (%)<input type="number" min="50" max="95" step="1" value={settingsDraft.threshold} onChange={e=>setNumber("threshold",e.target.value)}/></label>
          <label>Comisión por transacción (%)<input type="number" min="0" max="3" step=".01" value={settingsDraft.feePct} onChange={e=>setNumber("feePct",e.target.value)}/></label>
          <label>Deslizamiento por lado (%)<input type="number" min="0" max="2" step=".01" value={settingsDraft.slippagePct} onChange={e=>setNumber("slippagePct",e.target.value)}/></label>
          <label>Diferencial histórico estimado (%)<input type="number" min="0" max="3" step=".01" value={settingsDraft.historicalSpreadPct} onChange={e=>setNumber("historicalSpreadPct",e.target.value)}/></label>
          <label>Stop loss neto (%)<input type="number" min=".2" max="20" step=".1" value={settingsDraft.stopLossPct} onChange={e=>setNumber("stopLossPct",e.target.value)}/></label>
          <label>Take profit neto (%)<input type="number" min=".2" max="20" step=".1" value={settingsDraft.takeProfitPct} onChange={e=>setNumber("takeProfitPct",e.target.value)}/></label>
          <label>Límite de pérdida sobre capital (%)<input type="number" min="1" max="30" step=".5" value={settingsDraft.maxLossPct} onChange={e=>setNumber("maxLossPct",e.target.value)}/></label>
        </div><div className="tr-actions tr-settings-actions"><button className="button secondary" disabled={!dirty} onClick={()=>setSettingsDraft(settings)}>Descartar cambios</button><button className="button primary" disabled={!dirty||running} onClick={()=>apply()}>Aplicar y crear experimento</button></div>
        <p className="tr-note">Solo spot virtual, sin apalancamiento ni conexión de órdenes. El límite de pérdida y los stops se comprueban en cada cotización, por lo que un salto de precio puede atravesarlos. Los costes son editables y deben coincidir con el mercado en una futura validación.</p>
      </article>
      <article className="panel"><div className="tr-section-head"><div><h2>Datos del experimento</h2><p className="muted">Almacenamiento exclusivo de este navegador; no se mezcla con Facturas, Cuentas ni Supabase.</p></div><button className="button tr-stop" disabled={running} onClick={()=>apply(true)}>Reiniciar simulación</button></div></article>
    </div>}
    <footer className="tr-footnote">La automatización se ejecuta en esta pestaña mientras permanezca abierta y visible; puedes navegar por las demás secciones de Facturas. Si se suspende, cierra o recarga, no se simulan operaciones durante la ausencia y el bot vuelve pausado al recargar. No se envían órdenes reales. Los resultados son experimentales.</footer>
  </section>;
}

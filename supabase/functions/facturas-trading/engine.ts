/** Paper-trading engine. No broker credentials, orders or real-money execution. */
export const PAIRS = ["BTC/EUR", "ETH/EUR", "SOL/EUR"] as const;
export type Pair = `${string}/EUR`;
export const isPair=(p:unknown):p is Pair => typeof p==="string" && /^[A-Z0-9]{2,20}\/EUR$/.test(p);
export type Candle = { time: number; open: number; high: number; low: number; close: number; volume: number };
export type Market = { pair: Pair; candles: Candle[]; bid: number; ask: number; updatedAt: number };
export type Settings = {
  marketMode: "auto"|"single"; scanLimit:number; dailyTargetPct:number;
  pair: Pair; capital: number; orderSize: number; feePct: number; slippagePct: number;
  historicalSpreadPct: number; horizon: number; threshold: number; stopLossPct: number; takeProfitPct: number; maxLossPct: number;
};
export const DEFAULT_SETTINGS: Settings = {
  marketMode:"auto",scanLimit:8,dailyTargetPct:20,
  pair: "BTC/EUR", capital: 100, orderSize: 20, feePct: 0.8, slippagePct: 0.05,
  historicalSpreadPct: 0.1, horizon: 5, threshold: 60, stopLossPct: 2.5, takeProfitPct: 2, maxLossPct: 5
};
export const bounded = (n: unknown, fallback: number, min: number, max: number) =>
  typeof n === "number" && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
export function normalizeSettings(s?: Partial<Settings>): Settings {
  const capital = bounded(s?.capital, 100, 10, 10000);
  return {
    marketMode:s?.marketMode==="single"?"single":"auto",scanLimit:Math.round(bounded(s?.scanLimit,8,3,12)),dailyTargetPct:bounded(s?.dailyTargetPct,20,1,100),
    pair: isPair(s?.pair) ? s!.pair! : DEFAULT_SETTINGS.pair,
    capital, orderSize: bounded(s?.orderSize, Math.min(20, capital), 5, capital),
    feePct: bounded(s?.feePct, 0.8, 0, 3), slippagePct: bounded(s?.slippagePct, .05, 0, 2),
    historicalSpreadPct: bounded(s?.historicalSpreadPct, .1, 0, 3),
    horizon: [1, 3, 5, 10, 15].includes(s?.horizon ?? 0) ? s!.horizon! : 5,
    threshold: bounded(s?.threshold, 60, 50, 95),
    stopLossPct: bounded(s?.stopLossPct, 2.5, .2, 20),
    takeProfitPct: bounded(s?.takeProfitPct, 2, .2, 20),
    maxLossPct: bounded(s?.maxLossPct, 5, 1, 30)
  };
}
export type Signal = { probability: number | null; samples: number; positiveRate: number; trainedThrough: number | null };
type Example = { x: number[]; y: number; end: number };
type Model = { weights: number[]; center: number[]; scale: number[]; samples: number; positiveRate: number; trainedThrough: number };
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const mean = (xs: number[]) => sum(xs) / Math.max(1, xs.length);
const sigmoid = (x: number) => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, x))));
const spread = (s: Settings) => s.historicalSpreadPct / 200;
const fee = (s: Settings) => s.feePct / 100;
const slip = (s: Settings) => s.slippagePct / 100;
const entryPrice = (ask: number, s: Settings) => ask * (1 + slip(s));
const exitPrice = (bid: number, s: Settings) => bid * (1 - slip(s));

export function features(c: Candle[], i: number): number[] | null {
  if (i < 20) return null;
  const price = c[i].close;
  if (price <= 0) return null;
  const ret = (n: number) => Math.log(price / c[i-n].close);
  const recent = c.slice(i-14, i+1);
  const returns = recent.slice(1).map((v, j) => Math.log(v.close / recent[j].close));
  const avg = mean(returns);
  const volatility = Math.sqrt(mean(returns.map(r => (r - avg) ** 2)));
  const up = sum(returns.map(r => Math.max(0, r)));
  const down = sum(returns.map(r => Math.max(0, -r)));
  const volMean = mean(c.slice(i-20, i).map(v => v.volume));
  const x = [ret(1), ret(3), ret(5), ret(12), volatility,
    (up-down) / Math.max(up+down, 1e-10),
    Math.log((c[i].volume + 1e-8) / (volMean + 1e-8)),
    (c[i].high - c[i].low) / price,
    price / mean(c.slice(i-19,i+1).map(v => v.close)) - 1];
  return x.every(Number.isFinite) ? x : null;
}
function examples(c: Candle[], s: Settings): Example[] {
  const result: Example[] = [];
  for (let i=20; i+s.horizon+1<c.length; i++) {
    const x = features(c,i);
    const end = i+s.horizon+1;
    // At candle i close, enter at the following open. Label uses the horizon's next open.
    const buy = entryPrice(c[i+1].open*(1+spread(s)),s);
    const sell = exitPrice(c[end].open*(1-spread(s)),s);
    if (x && buy>0 && sell>0 && c[end].time-c[i].time === (s.horizon+1)*60000) {
      result.push({ x, y: sell*(1-fee(s))/(buy*(1+fee(s))) > 1 ? 1 : 0, end });
    }
  }
  return result;
}
function train(rows: Example[], through: number): Model | null {
  // A minimum of both classes avoids fabricating a predictive signal on one-sided data.
  if (rows.length<100 || sum(rows.map(r=>r.y))<5 || sum(rows.map(r=>1-r.y))<5) return null;
  const dim=rows[0].x.length;
  const center=Array.from({length:dim},(_,j)=>mean(rows.map(r=>r.x[j])));
  const scale=center.map((m,j)=>Math.max(1e-9,Math.sqrt(mean(rows.map(r=>(r.x[j]-m)**2)))));
  const standardized=rows.map(r=>({ y:r.y, x:[1,...r.x.map((v,j)=>Math.max(-6,Math.min(6,(v-center[j])/scale[j])))] }));
  const positiveRate=mean(rows.map(r=>r.y));
  const weights=[Math.log(positiveRate/(1-positiveRate)),...Array(dim).fill(0)] as number[];
  // Batch gradient descent with L2 regularization, fit exclusively on available labeled observations.
  for(let epoch=0;epoch<120;epoch++){
    const gradient=Array(weights.length).fill(0) as number[];
    for(const row of standardized){
      const error=sigmoid(sum(weights.map((w,j)=>w*row.x[j])))-row.y;
      for(let j=0;j<weights.length;j++) gradient[j]+=error*row.x[j];
    }
    for(let j=0;j<weights.length;j++) weights[j]-=.15*(gradient[j]/rows.length+(j? .015*weights[j]:0));
  }
  return {weights,center,scale,samples:rows.length,positiveRate,trainedThrough:through};
}
function predict(model: Model | null, x: number[] | null): number | null {
  if(!model || !x) return null;
  const v=[1,...x.map((a,j)=>Math.max(-6,Math.min(6,(a-model.center[j])/model.scale[j])))];
  return sigmoid(sum(model.weights.map((w,j)=>w*v[j])));
}
export function generateSignal(c: Candle[], s: Settings): Signal {
  const rows=examples(c,s);
  const trainedThrough=c.length?c[c.length-1].time:null;
  const model=train(rows,trainedThrough??0);
  return { probability:predict(model,features(c,c.length-1)), samples:rows.length,
    positiveRate:mean(rows.map(r=>r.y)), trainedThrough };
}
export type Position = { pair: Pair; entryAt: number; entry: number; quantity: number; budget: number; entryFee: number; probability: number; horizonMinutes?:number };
export type Trade = Position & { exitAt: number; exit: number; exitFee: number; pnl: number; reason: string };
export type EquityPoint = { time: number; value: number };
export type Paper = {
  cash: number; position: Position | null; trades: Trade[]; equity: EquityPoint[];
  lastCandle: number; halt: string | null; initial: number; peak: number; worstDrawdown: number; totalFees: number;
  closedCount: number; wins: number; realized: number;
};
export function newPaper(capital:number):Paper {
  return {cash:capital, position:null, trades:[], equity:[], lastCandle:0, halt:null, initial:capital,
    peak:capital,worstDrawdown:0,totalFees:0,closedCount:0,wins:0,realized:0};
}
export function liquidationValue(p: Paper, bid: number, s: Settings): number {
  return p.cash + (p.position ? p.position.quantity*exitPrice(bid,s)*(1-fee(s)) : 0);
}
function buy(p: Paper, ask: number, at: number, probability: number, s:Settings):Paper {
  const budget=Math.min(s.orderSize,p.cash);
  if(budget<5 || p.position || ask<=0 || p.halt) return p;
  const entry=entryPrice(ask,s);
  const notional=budget/(1+fee(s));
  const entryFee=budget-notional;
  return {...p,cash:p.cash-budget,position:{pair:s.pair,entryAt:at,entry,quantity:notional/entry,budget,entryFee,probability,horizonMinutes:s.horizon},
    totalFees:p.totalFees+entryFee};
}
export function closePaper(p: Paper,bid:number,at:number,s:Settings,reason:string):Paper {
  if(!p.position || !(bid>0)) return p;
  const pos=p.position;
  const exit=exitPrice(bid,s), gross=pos.quantity*exit, exitFee=gross*fee(s), proceeds=gross-exitFee;
  const pnl=proceeds-pos.budget;
  const trade={...pos,exitAt:at,exit,exitFee,pnl,reason};
  return {...p,cash:p.cash+proceeds,position:null,trades:[...p.trades,trade].slice(-1000),
    totalFees:p.totalFees+exitFee,closedCount:p.closedCount+1,wins:p.wins+(pnl>0?1:0),realized:p.realized+pnl};
}
function track(p:Paper,bid:number,at:number,s:Settings):Paper {
  const value=liquidationValue(p,bid,s);
  const peak=Math.max(p.peak,value);
  return {...p,peak,worstDrawdown:Math.max(p.worstDrawdown,(peak-value)/peak*100),
    equity:[...p.equity.filter(point=>point.time!==at),{time:at,value}].slice(-1440)};
}
function evaluateExit(p:Paper,bid:number,at:number,s:Settings):string|null {
  if(!p.position) return null;
  const pos=p.position;
  const netReturn=(pos.quantity*exitPrice(bid,s)*(1-fee(s))/pos.budget-1)*100;
  if(netReturn<=-s.stopLossPct) return "Stop loss";
  if(netReturn>=s.takeProfitPct) return "Take profit";
  if(at-pos.entryAt>=(pos.horizonMinutes??s.horizon)*60000) return "Tiempo máximo";
  return null;
}
/** Uses only a fresh observed bid/ask; never simulates fills retroactively on reconnect. */
export function paperTick(p:Paper,market:Market,signal:Signal,s:Settings,allowEntry=true,explore=false,riskFloor=p.initial*(1-s.maxLossPct/100)):Paper {
  if((p.position&&p.position.pair!==market.pair) || market.pair!==s.pair || !(market.bid>0) || market.ask<market.bid || !market.candles.length) return p;
  const at=market.updatedAt;
  const candle=market.candles[market.candles.length-1].time;
  const newCandle=candle>p.lastCandle;
  let next={...p,lastCandle:Math.max(candle,p.lastCandle)};
  const reachedLimit=liquidationValue(next,market.bid,s)<=riskFloor;
  if(reachedLimit){
    next=closePaper(next,market.bid,at,s,"Límite de pérdida");
    next={...next,halt:"Límite de pérdida alcanzado"};
  } else if (next.position){
    const reason=evaluateExit(next,market.bid,at,s);
    if(reason) next=closePaper(next,market.bid,at,s,reason);
  } else if(allowEntry && !next.halt && newCandle && signal.probability!==null && (explore||signal.probability>=s.threshold/100)){
    // Avoid entering on a very wide book or an already-obsolete candle.
    const actualSpread=(market.ask-market.bid)/((market.ask+market.bid)/2)*100;
    if(actualSpread<=Math.max(.15,s.historicalSpreadPct*2) && at-candle<=180000){
      next=buy(next,market.ask,at,signal.probability,s);
    }
  }
  return track(next,market.bid,at,s);
}
export type Backtest = { paper: Paper; from: number; to: number; tested: number; predictions: number; correct: number; baseline: number };
export function runBacktest(c:Candle[],s:Settings):Backtest|null {
  if(c.length<220) return null;
  const rows=examples(c,s);
  const start=Math.max(150,Math.floor(c.length*.55));
  let p=newPaper(s.capital), model:Model|null=null, predictions=0,correct=0;
  // Each test iteration predicts from previous closed candle. Fit only labels already realized at that cutoff.
  for(let i=start;i<c.length;i++){
    const prev=i-1;
    if(i===start || (i-start)%60===0) model=train(rows.filter(r=>r.end<=prev),c[prev].time);
    const probability=predict(model,features(c,prev));
    const label=rows.find(r=>r.end===prev+s.horizon+1);
    if(probability!==null && label){ predictions++; if((probability>=.5?1:0)===label.y)correct++; }
    const bid=c[i].open*(1-spread(s)),ask=c[i].open*(1+spread(s)),at=c[i].time;
    const signal={probability,samples:model?.samples??0,positiveRate:model?.positiveRate??0,trainedThrough:model?.trainedThrough??null};
    const market={pair:s.pair,candles:[c[prev]],bid,ask,updatedAt:at};
    p=paperTick(p,market,signal,s,i<c.length-1);
  }
  const last=c[c.length-1];
  p=closePaper(p,last.close*(1-spread(s)),last.time+60000,s,"Fin del backtest");
  p=track(p,last.close*(1-spread(s)),last.time+60000,s);
  const initialBuy=entryPrice(c[start].open*(1+spread(s)),s)*(1+fee(s));
  const finalSell=exitPrice(last.close*(1-spread(s)),s)*(1-fee(s));
  return {paper:p,from:c[start].time,to:last.time+60000,tested:c.length-start,predictions,correct,baseline:s.capital*(finalSell/initialBuy-1)};
}


// Comparable return forecasts from historical neighborhoods. No future observations
// enter the current features or completed training labels.
export type Forecast={pair:Pair;horizon:number;grossPct:number;netPct:number;probabilityUp:number;probabilityNet:number;samples:number;trainedThrough:number;spreadPct:number;volumeEur:number;bid:number;ask:number;updatedAt:number};
export type Quote={pair:Pair;bid:number;ask:number;updatedAt:number};
export type UniverseAsset={pair:Pair;symbol:string;volumeEur:number;spreadPct:number;minEur:number;orderMin?:number;costMin?:number;range24Pct?:number};
export type ScreenPoint={time:number;mid:number};
export type ScreenAsset=UniverseAsset & {score:number;momentum1:number|null;momentum5:number|null;momentum15:number|null;range5:number;updatedAt:number;points:ScreenPoint[]};
export type Observation={pair:Pair;at:number;due:number;entryAsk:number;entryMid:number;grossPct:number;netPct:number;probabilityNet:number;feePct:number;slippagePct:number};
export type ObservationResult={pair:Pair;at:number;finished:number;predictedGross:number;predictedNet:number;grossPct:number;netPct:number};
export type ObservationStat={count:number;directionCorrect:number;profitable:number;grossSum:number;netSum:number;predictedNetSum:number};
export type ObservationLedger={pendingCount?:number;pending:Observation[];latest:ObservationResult[];total:ObservationStat;byPair:Record<string,ObservationStat>;expired:number};
export type Reference={pair:Pair;entryAt:number;entry:number;quantity:number;value:number;updatedAt:number};
export type Daily={day:string;main:number;explore:number;reference:number|null};
export type Rotation={paper:Paper;startedAt:number;day:string;dayOpening:number};
export type Lab={trials?:Trial[];rotationLead?:Forecast|null;decision?:string;rotation?:Rotation;universe?:UniverseAsset[];screen?:ScreenAsset[];analysedAt?:Record<string,number>;screenAt?:number;observations?:ObservationLedger;rotationSelection?:{pair:Pair;budget:number;netPct:number;grossPct:number;at:number}|null;universeCount:number;eligibleCount:number;shortlist:UniverseAsset[];broadAt:number;scanAt:number;forecasts:Forecast[];quotes:Record<string,Quote>;exploration:Paper;reference:Reference|null;daily:Daily|null;scanErrors:number};
export function forecastMarket(m:Market,s:Settings,volumeEur=0,cache?:(number[]|null)[]):Forecast|null {
 const c=m.candles, through=c.at(-1)?.time??0, current=cache?cache[c.length-1]:features(c,c.length-1);
 if(!current||c.length<150||m.updatedAt-through>180000)return null;
 const h=s.horizon;
 const rows:{x:number[];r:number}[]=[];
 for(let i=20;i+h+1<c.length;i++){
  const end=i+h+1;
  if(c[end].time-c[i].time!==(h+1)*60000||c[i+1].open<=0)continue;
  const x=cache?cache[i]:features(c,i);
  if(x)rows.push({x,r:c[end].open/c[i+1].open-1});
 }
 if(rows.length<100)return null;
 // One pass over training features, then a bounded list of 40 nearest neighbours.
 const center=current.map(()=>0),variance=current.map(()=>0);
 for(let i=0;i<rows.length;i++){
  const x=rows[i].x;
  for(let j=0;j<x.length;j++){
   const delta=x[j]-center[j];center[j]+=delta/(i+1);
   variance[j]+=delta*(x[j]-center[j]);
  }
 }
 const scale=variance.map(v=>Math.max(1e-8,Math.sqrt(Math.max(0,v)/rows.length)));
 const neighbors:{r:number;d:number}[]=[];
 for(const row of rows){
  let d=0;
  for(let j=0;j<current.length;j++)d+=Math.min(36,((row.x[j]-current[j])/scale[j])**2);
  if(neighbors.length===40&&d>=neighbors[39].d)continue;
  let index=neighbors.length;
  while(index>0&&neighbors[index-1].d>d)index--;
  neighbors.splice(index,0,{r:row.r,d});if(neighbors.length>40)neighbors.pop();
 }
 const factor=exitPrice(m.bid,s)*(1-fee(s))/(entryPrice(m.ask,s)*(1+fee(s)));
 const w=neighbors.map(r=>1/(.5+Math.sqrt(r.d))), total=sum(w);
 const expected=(fn:(r:number)=>number)=>sum(neighbors.map((r,i)=>w[i]*fn(r.r)))/total;
 return {pair:m.pair,horizon:h,grossPct:expected(r=>r)*100,netPct:expected(r=>(1+r)*factor-1)*100,
  probabilityUp:expected(r=>r>0?1:0),probabilityNet:expected(r=>(1+r)*factor>1?1:0),samples:rows.length,
  trainedThrough:through,spreadPct:(m.ask-m.bid)/((m.ask+m.bid)/2)*100,volumeEur,bid:m.bid,ask:m.ask,updatedAt:m.updatedAt};
}
export function rankForecasts(f:Forecast[]):Forecast[]{return [...f].sort((a,b)=>b.netPct-a.netPct||b.probabilityNet-a.probabilityNet||a.pair.localeCompare(b.pair));}
export function paperValue(p:Paper):number{return p.position?p.equity.at(-1)?.value??p.cash+p.position.budget:p.cash;}
export function referenceTick(ref:Reference|null,q:Quote,s:Settings):Reference{
 if(!ref){const entry=entryPrice(q.ask,s),quantity=s.capital/(1+fee(s))/entry;ref={pair:q.pair,entryAt:q.updatedAt,entry,quantity,value:s.capital,updatedAt:q.updatedAt};}
 return ref.pair===q.pair?{...ref,value:ref.quantity*exitPrice(q.bid,s)*(1-fee(s)),updatedAt:q.updatedAt}:ref;
}
export function madridDay(at:number){return new Intl.DateTimeFormat("sv-SE",{timeZone:"Europe/Madrid",year:"numeric",month:"2-digit",day:"2-digit"}).format(at);}

// Independent continuous paper-only experiment. Never replenish or overwrite a prior account.
export const ROTATION_DAY_HALT="Pausa por pérdida diaria · reanuda mañana";
export const ROTATION_TOTAL_HALT="Límite acumulado de pérdida alcanzado";
export const ROTATION_CASH_HALT="Capital virtual insuficiente";
export function prepareRotation(previous:Rotation|undefined,s:Settings,now:number):Rotation{
 const day=madridDay(now);
 if(!previous)return {paper:newPaper(s.capital),startedAt:now,day,dayOpening:s.capital};
 if(previous.day===day)return previous;
 return {...previous,day,dayOpening:paperValue(previous.paper),paper:{...previous.paper,halt:previous.paper.halt===ROTATION_DAY_HALT?null:previous.paper.halt}};
}
export function rotationBudget(p:Paper,s:Settings):number{
 return Math.min(p.cash,s.orderSize,Math.max(5,Math.min(10,paperValue(p)*.05)));
}
export function rotationFloor(r:Rotation,s:Settings):number{
 return Math.max(r.paper.initial*.5,r.dayOpening*(1-s.maxLossPct/100));
}
export function rotationFinish(r:Rotation,p:Paper,s:Settings):Rotation{
 const value=paperValue(p);
 if(value<=p.initial*.5)p={...p,halt:ROTATION_TOTAL_HALT};
 else if(!p.position&&p.cash<5)p={...p,halt:ROTATION_CASH_HALT};
 else if(value<=rotationFloor(r,s)&&!p.position)p={...p,halt:ROTATION_DAY_HALT};
 return {...r,paper:p};
}

// Market-wide minute samples. No permanently reserved asset, no previous-day price used as a short-term return.
export function screenMarket(assets:UniverseAsset[],quotes:Record<string,Quote>,previous:ScreenAsset[],now:number,s:Settings):ScreenAsset[]{
 const old=new Map(previous.map(a=>[a.pair,a]));
 return assets.flatMap(a=>{
  const q=quotes[a.pair];if(!q||now-q.updatedAt>25000)return [];
  const mid=(q.bid+q.ask)/2,spreadPct=(q.ask-q.bid)/mid*100;
  const minEur=Math.max(a.costMin??0,(a.orderMin??0)*q.ask,a.costMin===undefined&&a.orderMin===undefined?a.minEur:0);
  const recent=(old.get(a.pair)?.points??[]).filter(p=>p.time>=now-17*60000&&Math.floor(p.time/60000)!==Math.floor(q.updatedAt/60000));
  const points=[...recent,{time:q.updatedAt,mid}].slice(-18);
  const mom=(minutes:number)=>{const target=q.updatedAt-minutes*60000;const p=[...recent].reverse().find(p=>p.time<=target+15000&&p.time>=target-90000);return p?(mid/p.mid-1)*100:null;};
  const momentum1=mom(1),momentum5=mom(5),momentum15=mom(15);
  const window=points.filter(p=>p.time>=q.updatedAt-5*60000).map(p=>p.mid);
  const range5=(Math.max(...window)-Math.min(...window))/mid*100;
  const score=.55*Math.max(0,momentum1??0)+.45*Math.max(0,momentum5??0)+.18*Math.max(0,momentum15??0)+.30*range5+(momentum5===null?.06*Math.min(15,a.range24Pct??0):0)-spreadPct;
  return [{...a,minEur,spreadPct,score,momentum1,momentum5,momentum15,range5,updatedAt:q.updatedAt,points}];
 }).sort((a,b)=>b.score-a.score||a.pair.localeCompare(b.pair));
}
export function eligibleScreen(screen:ScreenAsset[],s:Settings):ScreenAsset[]{
 return screen.filter(a=>a.spreadPct<=Math.max(.15,s.historicalSpreadPct*2)&&a.minEur*(1+s.feePct/100)*(1+s.slippagePct/100)<=s.orderSize);
}
export function selectMarkets(screen:ScreenAsset[],last:Record<string,number>,limit:number):ScreenAsset[]{
 if(screen.length<=limit)return screen;
 const lead=screen.slice(0,Math.ceil(limit/2)),seen=new Set(lead.map(a=>a.pair));
 const remaining=screen.filter(a=>!seen.has(a.pair)).sort((a,b)=>(last[a.pair]??0)-(last[b.pair]??0)||b.score-a.score||a.pair.localeCompare(b.pair));
 return [...lead,...remaining.slice(0,Math.max(0,limit-lead.length))];
}
export function rotationOrderBudget(p:Paper,s:Settings,minEur:number):number|null{
 const base=rotationBudget(p,s),cap=Math.min(10,s.orderSize,p.cash);
 const needed=Math.ceil((minEur*(1+s.feePct/100)*(1+s.slippagePct/100)+.01)*100)/100;
 const size=Math.max(base,needed);
 return size>=5&&size<=cap?size:null;
}
export function selectRotation(forecasts:Forecast[],screen:UniverseAsset[],p:Paper,s:Settings,now:number):{forecast:Forecast;budget:number}|null{
 // A losing asset does not get repeatedly sampled immediately. Any asset can qualify again after cooldown.
 const lostRecently=new Set(p.trades.filter(t=>t.pnl<0&&now-t.exitAt<15*60000).map(t=>t.pair));
 const byPair=new Map(screen.map(a=>[a.pair,a]));
 for(const f of rankForecasts(forecasts)){
  const a=byPair.get(f.pair);if(!a||!(f.netPct>0)||!(f.grossPct>0)||lostRecently.has(f.pair))continue;
  const budget=rotationOrderBudget(p,s,a.minEur);
  if(budget!==null)return {forecast:f,budget};
 }
 return null;
}
const zeroObservation=():ObservationStat=>({count:0,directionCorrect:0,profitable:0,grossSum:0,netSum:0,predictedNetSum:0});
function addObservation(stat:ObservationStat,r:ObservationResult):ObservationStat{
 return {count:stat.count+1,directionCorrect:stat.directionCorrect+(Math.sign(r.grossPct)===Math.sign(r.predictedGross)?1:0),profitable:stat.profitable+(r.netPct>0?1:0),grossSum:stat.grossSum+r.grossPct,netSum:stat.netSum+r.netPct,predictedNetSum:stat.predictedNetSum+r.predictedNet};
}
export function observeForecasts(previous:ObservationLedger|undefined,forecasts:Forecast[],quotes:Record<string,Quote>,now:number,s:Settings):ObservationLedger{
 const ledger=previous??{pending:[],latest:[],total:zeroObservation(),byPair:{},expired:0};
 let total=ledger.total,expired=ledger.expired;const byPair={...ledger.byPair},latest=[...ledger.latest],pending:Observation[]=[];
 for(const o of ledger.pending){
  if(now<o.due){pending.push(o);continue;}
  const q=quotes[o.pair];
  if(q&&q.updatedAt>=o.due&&q.updatedAt<=o.due+90000&&now-q.updatedAt<=25000){
   const grossPct=((q.bid+q.ask)/2/o.entryMid-1)*100;
   const netPct=(q.bid*(1-o.slippagePct/100)*(1-o.feePct/100)/(o.entryAsk*(1+o.slippagePct/100)*(1+o.feePct/100))-1)*100;
   const r={pair:o.pair,at:o.at,finished:q.updatedAt,predictedGross:o.grossPct,predictedNet:o.netPct,grossPct,netPct};
   total=addObservation(total,r);byPair[o.pair]=addObservation(byPair[o.pair]??zeroObservation(),r);latest.push(r);
  }else if(now>o.due+90000)expired++;else pending.push(o);
 }
 for(const f of forecasts){
  const q=quotes[f.pair];if(!q||now-q.updatedAt>25000||pending.some(o=>o.pair===f.pair&&o.at===q.updatedAt))continue;
  pending.push({pair:f.pair,at:q.updatedAt,due:q.updatedAt+f.horizon*60000,entryAsk:q.ask,entryMid:(q.bid+q.ask)/2,grossPct:f.grossPct,netPct:f.netPct,probabilityNet:f.probabilityNet,feePct:s.feePct,slippagePct:s.slippagePct});
 }
 return {pending,latest:latest.slice(-100),total,byPair,expired};
}

export const WINDOWS=[5,15,30,60,240];
export type Setup=Forecast & {volumeRatio:number;breakout:boolean;adjusted:number};
export type Trial={breaks?:number;breakSum?:number;h:number;lead:Setup|null;sample:Setup|null;count:number;expired:number;wins:number;sum:number;cheapSum:number;bias:number;last?:{pair:Pair;net:number;cheap:number;time:number};};
export function emptyTrial(h:number):Trial{
 return {h,lead:null,sample:null,count:0,expired:0,wins:0,sum:0,cheapSum:0,bias:0};
}
export function forecastsForWindows(m:Market,s:Settings,volume:number):Setup[]{
 const c=m.candles;
 if(c.length<150)return [];
 const cache=c.map((_,i)=>features(c,i));
 const prior=c.slice(-21,-1),avg=mean(prior.map(x=>x.volume)),last=c[c.length-1];
 const volumeRatio=avg>0?last.volume/avg:0;
 const breakout=last.close>Math.max(...prior.map(x=>x.high));
 return [...new Set([...WINDOWS,s.horizon])].flatMap(horizon=>{
  const f=forecastMarket(m,{...s,horizon},volume,cache);
  return f?[{...f,volumeRatio,breakout,adjusted:f.netPct}]:[];
 });
}
// One non-overlapping best-candidate observation per window. No cash, no orders.
export function updateTrials(old:Trial[]|undefined,forecasts:Setup[]|null,quotes:Record<string,Quote>,now:number,s:Settings):Trial[]{
 return WINDOWS.map(h=>{
  const t={...(old?.find(x=>x.h===h)??emptyTrial(h))};
  const o=t.sample;
  if(o){
   const due=o.updatedAt+h*60000,q=quotes[o.pair];
   if(q&&q.updatedAt>=due&&q.updatedAt<=due+90000&&now-q.updatedAt<=25000&&q.bid>0){
    const value=(rate:number)=>(exitPrice(q.bid,s)*(1-rate)/(entryPrice(o.ask,s)*(1+rate))-1)*100;
    const net=value(fee(s)),cheap=value(.0025);
    if(o.breakout&&o.volumeRatio>=2){t.breaks=(t.breaks??0)+1;t.breakSum=(t.breakSum??0)+net;}
    t.count++;t.sum+=net;t.cheapSum+=cheap;t.wins+=Number(net>0);
    t.bias+= (Math.max(-2,Math.min(2,net-o.netPct))-t.bias)/Math.min(t.count,30);
    t.last={pair:o.pair,net,cheap,time:q.updatedAt};t.sample=null;
   }else if(now>due+90000){t.expired++;t.sample=null;}
  }
  if(forecasts){
   // Previous completed errors may discount optimistic windows, never boost a negative forecast.
   const penalty=t.count>=20?Math.min(.75,Math.max(0,-t.bias)):0;
   const ranked=forecasts.filter(f=>f.horizon===h&&now-f.updatedAt<=25000&&now-f.trainedThrough<=180000)
    .map(f=>({...f,adjusted:f.netPct-penalty}))
    .sort((a,b)=>b.adjusted-a.adjusted||Number(b.breakout&&b.volumeRatio>=2)-Number(a.breakout&&a.volumeRatio>=2)||b.volumeRatio-a.volumeRatio);
   t.lead=ranked[0]??null;
   if(!t.sample&&t.lead&&(!t.last||t.lead.updatedAt>=t.last.time))t.sample=t.lead;
  }
  return t;
 });
}
export function adjustedPool(rows:Setup[],trials:Trial[]):Forecast[]{
 return rankForecasts(rows.flatMap(f=>{
  const t=trials.find(x=>x.h===f.horizon);
  if(!t?.lead)return [];
  return [{...f,netPct:f.netPct-(t.lead.netPct-t.lead.adjusted)}];
 }));
}

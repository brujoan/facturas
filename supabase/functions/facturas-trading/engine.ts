/** Paper-trading engine. No broker credentials, orders or real-money execution. */
export const PAIRS = ["BTC/EUR", "ETH/EUR", "SOL/EUR"] as const;
export type Pair = typeof PAIRS[number];
export type Candle = { time: number; open: number; high: number; low: number; close: number; volume: number };
export type Market = { pair: Pair; candles: Candle[]; bid: number; ask: number; updatedAt: number };
export type Settings = {
  pair: Pair; capital: number; orderSize: number; feePct: number; slippagePct: number;
  historicalSpreadPct: number; horizon: number; threshold: number; stopLossPct: number; takeProfitPct: number; maxLossPct: number;
};
export const DEFAULT_SETTINGS: Settings = {
  pair: "BTC/EUR", capital: 100, orderSize: 20, feePct: 0.8, slippagePct: 0.05,
  historicalSpreadPct: 0.1, horizon: 5, threshold: 60, stopLossPct: 2.5, takeProfitPct: 2, maxLossPct: 5
};
export const bounded = (n: unknown, fallback: number, min: number, max: number) =>
  typeof n === "number" && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
export function normalizeSettings(s?: Partial<Settings>): Settings {
  const capital = bounded(s?.capital, 100, 10, 10000);
  return {
    pair: PAIRS.includes(s?.pair as Pair) ? s!.pair! : DEFAULT_SETTINGS.pair,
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
export type Position = { pair: Pair; entryAt: number; entry: number; quantity: number; budget: number; entryFee: number; probability: number };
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
  return {...p,cash:p.cash-budget,position:{pair:s.pair,entryAt:at,entry,quantity:notional/entry,budget,entryFee,probability},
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
  if(at-pos.entryAt>=s.horizon*60000) return "Tiempo máximo";
  return null;
}
/** Uses only a fresh observed bid/ask; never simulates fills retroactively on reconnect. */
export function paperTick(p:Paper,market:Market,signal:Signal,s:Settings,allowEntry=true):Paper {
  if(market.pair!==s.pair || !(market.bid>0) || market.ask<market.bid || !market.candles.length) return p;
  const at=market.updatedAt;
  const candle=market.candles[market.candles.length-1].time;
  const newCandle=candle>p.lastCandle;
  let next={...p,lastCandle:Math.max(candle,p.lastCandle)};
  const reachedLimit=liquidationValue(next,market.bid,s)<=p.initial*(1-s.maxLossPct/100);
  if(reachedLimit){
    next=closePaper(next,market.bid,at,s,"Límite de pérdida");
    next={...next,halt:"Límite de pérdida alcanzado"};
  } else if (next.position){
    const reason=evaluateExit(next,market.bid,at,s);
    if(reason) next=closePaper(next,market.bid,at,s,reason);
  } else if(allowEntry && !next.halt && newCandle && signal.probability!==null && signal.probability>=s.threshold/100){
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

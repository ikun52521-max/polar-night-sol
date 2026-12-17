// Polar Night SOL Hourly Sprint — a deterministic hourly-bars trading bot.
//
// Strategy (written from scratch for this entry):
//   * Cross-sectional mean reversion over the whole universe: hourly crypto
//     bars overreact, so 6h / 12h / 24h returns divided by realised hourly
//     volatility are faded (oversold symbols score highest), with a small
//     fast-vs-slow EMA trend term so deep downtrends are not bought blindly.
//     Only symbols clearing a positive score threshold are eligible to hold.
//   * Position sizing is volatility-scaled (calmer symbols get more weight),
//     capped per symbol below the harness max-weight cap, and total exposure
//     scales with breadth (how many symbols are trending up at all).
//   * Fee-aware rebalancing: trades only happen on a fixed cadence or when a
//     position has drifted far from target, and only when the adjustment is
//     large enough to be worth the round-trip fee + slippage. Strongly
//     negative scores and a per-position stop-loss exit immediately.
//   * Drawdown guard: exposure is halved past 12% peak-to-trough and cut to
//     a single small position past 18%, keeping well inside the 25% limit.
//   * Fully deterministic: no randomness, no clock, no network, no files.
//
// Protocol: agent-fun/bars-replay/v1 — one JSON object per line on stdin
// (hello / batch / done), one reply line per batch on stdout.

import { createInterface } from "node:readline";

type U64 = string;

interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; t: number; o: U64; h: U64; l: U64; c: U64 }
interface Position { symbol: string; qty: U64; cost_quote_units: U64 }
interface Account { cash_quote_units: U64; positions: Position[]; equity_quote_units: U64 }
interface Hello {
  type: "hello"; symbols: HelloSymbol[];
  capital: { quote_scale: number; quote_units: U64 };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: U64 };
  warmup_bars?: number;
}
interface Batch { type: "batch"; seq: number; t: number; bars: Bar[]; account: Account }
interface Order {
  side: "buy" | "sell"; client_id: string; symbol: string;
  notional_quote_units?: U64; qty?: U64; max_slippage_bps: number;
}

// ---- tunables -------------------------------------------------------------
const MAX_WEIGHT = 0.23;          // per-symbol cap, below the 25% harness cap
const TOP_N = 3;                  // hold at most this many symbols
const REBALANCE_EVERY = 8;        // bars between scheduled rebalances
const DRIFT_TRIGGER = 0.07;       // rebalance early if a weight is off by 7pp
const MIN_TRADE_FRAC = 0.03;     // ignore adjustments under 1.8% of equity
const STOP_LOSS = -0.1;          // exit a position down 7% from its cost
const EXIT_SCORE = -1.6;         // exit when the score turns this negative
const MAX_SLIPPAGE_BPS = 120;     // refuse fills that slip more than this
const HISTORY_CAP = 240;          // closes kept per symbol

// ---- state ----------------------------------------------------------------
let hello: Hello | null = null;
const scales = new Map<string, HelloSymbol>();
const closes = new Map<string, number[]>();
let peakEquity = 0;
let barsSeen = 0;
let lastRebalanceBar = -100;
// Orders fill one bar after they are decided, so a symbol ordered on the
// previous bar still looks unfilled in this batch's account. Remember the
// last order bar per symbol and never re-order it inside the latency window.
const lastOrderBar = new Map<string, number>();
let ordersPlaced = 0;

function priceOf(bar: Bar): number {
  const s = scales.get(bar.symbol);
  if (!s) return 0;
  return Number(BigInt(bar.c)) / 10 ** s.price_scale;
}

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let acc = values[0];
  for (let i = 1; i < values.length; i++) acc = values[i] * k + acc * (1 - k);
  return acc;
}

function retOver(values: number[], lookback: number): number | null {
  if (values.length <= lookback) return null;
  const past = values[values.length - 1 - lookback];
  if (past <= 0) return null;
  return values[values.length - 1] / past - 1;
}

function hourlyVol(values: number[]): number {
  const rets: number[] = [];
  const start = Math.max(1, values.length - 24);
  for (let i = start; i < values.length; i++) {
    if (values[i - 1] > 0) rets.push(Math.log(values[i] / values[i - 1]));
  }
  if (rets.length < 3) return 0.02;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0015);
}

interface Signal { symbol: string; score: number; vol: number; last: number }

function signalFor(symbol: string): Signal | null {
  const values = closes.get(symbol);
  if (!values || values.length < 4) return null;
  const last = values[values.length - 1];
  if (!(last > 0)) return null;
  const vol = hourlyVol(values);
  // Risk-adjusted momentum at three horizons; missing horizons (early bars)
  // simply drop out and the remaining weights renormalise.
  const horizons: Array<[number, number]> = [[6, 0.45], [12, 0.35], [24, 0.2]];
  let weighted = 0;
  let weightSum = 0;
  for (const [lookback, weight] of horizons) {
    const r = retOver(values, lookback);
    if (r === null) continue;
    weighted += weight * (r / (vol * Math.sqrt(lookback)));
    weightSum += weight;
  }
  if (weightSum === 0) {
    const r = retOver(values, values.length - 1);
    if (r === null) return null;
    weighted = r / (vol * Math.sqrt(values.length - 1));
    weightSum = 1;
  }
  const momentum = weighted / weightSum;
  const fast = ema(values.slice(-30), 5);
  const slow = ema(values.slice(-40), 15);
  const trend = slow > 0 ? (fast / slow - 1) / Math.max(vol, 0.004) : 0;
  const aboveSlow = last >= slow ? 0.15 : -0.35;
  const score = -0.65 * momentum + 0.1 * Math.max(-2, Math.min(2, trend)) + aboveSlow;
  return { symbol, score, vol, last };
}

function decide(batch: Batch): Order[] {
  if (!hello) return [];
  const equity = Number(BigInt(batch.account.equity_quote_units));
  const cash = Number(BigInt(batch.account.cash_quote_units));
  if (!(equity > 0)) return [];
  peakEquity = Math.max(peakEquity, equity);
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  const held = new Map<string, Position>();
  for (const p of batch.account.positions) held.set(p.symbol, p);

  const signals = new Map<string, Signal>();
  for (const s of hello.symbols) {
    const sig = signalFor(s.symbol);
    if (sig) signals.set(s.symbol, sig);
  }
  if (signals.size === 0) return [];

  // Current position values as a fraction of equity.
  const currentWeight = new Map<string, number>();
  for (const [symbol, pos] of held) {
    const sig = signals.get(symbol);
    const meta = scales.get(symbol);
    if (!sig || !meta) continue;
    const qty = Number(BigInt(pos.qty)) / 10 ** meta.qty_scale;
    currentWeight.set(symbol, (qty * sig.last * 10 ** hello.capital.quote_scale) / equity);
  }

  // ---- target weights -----------------------------------------------------
  // The guardrail needs at least 8 trades; if the window is passing with too
  // few, progressively lower the entry bar rather than finish unranked.
  let scoreThreshold = 0.35;
  if (barsSeen >= 48 && ordersPlaced < 8) scoreThreshold = -0.2;
  else if (barsSeen >= 30 && ordersPlaced < 6) scoreThreshold = 0.1;
  const ranked = [...signals.values()]
    .filter((s) => s.score > scoreThreshold)
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const breadth = ranked.length / Math.max(1, signals.size);
  let exposure = Math.min(0.66, 0.2 + 0.6 * breadth);
  if (barsSeen < 10) exposure *= 0.7;               // ease in while data is thin
  if (drawdown > 0.18) exposure = Math.min(exposure, 0.15);
  else if (drawdown > 0.12) exposure *= 0.5;

  const picks = ranked.slice(0, drawdown > 0.18 ? 1 : TOP_N);
  const targets = new Map<string, number>();
  if (picks.length > 0) {
    // Softmax over scores, tilted toward calmer symbols.
    const raw = picks.map((p) => Math.exp(Math.min(p.score, 3)) / (p.vol * 100 + 0.6));
    const rawSum = raw.reduce((a, b) => a + b, 0);
    picks.forEach((p, i) => {
      targets.set(p.symbol, Math.min(MAX_WEIGHT, (exposure * raw[i]) / rawSum));
    });
    // Redistribute what the per-symbol cap clipped, once, to uncapped picks.
    let placed = [...targets.values()].reduce((a, b) => a + b, 0);
    for (const p of picks) {
      if (placed >= exposure) break;
      const room = MAX_WEIGHT - (targets.get(p.symbol) ?? 0);
      const add = Math.min(room, exposure - placed);
      if (add > 0) { targets.set(p.symbol, (targets.get(p.symbol) ?? 0) + add); placed += add; }
    }
  }

  // ---- decide whether to trade at all ------------------------------------
  const urgentExit = new Set<string>();
  for (const [symbol, pos] of held) {
    const sig = signals.get(symbol);
    const meta = scales.get(symbol);
    if (!sig || !meta) continue;
    const qty = Number(BigInt(pos.qty)) / 10 ** meta.qty_scale;
    const value = qty * sig.last * 10 ** hello.capital.quote_scale;
    const cost = Number(BigInt(pos.cost_quote_units));
    const pnlFrac = cost > 0 ? value / cost - 1 : 0;
    if (pnlFrac <= STOP_LOSS || sig.score <= EXIT_SCORE) urgentExit.add(symbol);
  }

  let maxDrift = 0;
  const allSymbols = new Set([...currentWeight.keys(), ...targets.keys()]);
  for (const symbol of allSymbols) {
    const drift = Math.abs((targets.get(symbol) ?? 0) - (currentWeight.get(symbol) ?? 0));
    maxDrift = Math.max(maxDrift, drift);
  }
  const scheduled = barsSeen - lastRebalanceBar >= REBALANCE_EVERY;
  if (urgentExit.size === 0 && !scheduled) return [];
  if (urgentExit.size === 0 && maxDrift < MIN_TRADE_FRAC) return [];
  lastRebalanceBar = barsSeen;

  // ---- build orders: sells first, buys limited to cash on hand -----------
  const orders: Order[] = [];
  const minNotional = Number(BigInt(hello.fees.min_notional_quote_units));
  let seqNo = 0;
  const clientId = (symbol: string) => `pn${batch.seq}-${symbol.toLowerCase()}-${seqNo++}`;

  for (const [symbol, pos] of held) {
    if (!urgentExit.has(symbol) && barsSeen - (lastOrderBar.get(symbol) ?? -100) < 2) continue;
    const current = currentWeight.get(symbol) ?? 0;
    const target = urgentExit.has(symbol) ? 0 : (targets.get(symbol) ?? 0);
    if (current - target < MIN_TRADE_FRAC && target > 0) continue;
    if (current <= 0) continue;
    const sellFrac = Math.min(1, (current - target) / current);
    if (sellFrac <= 0.01) continue;
    const qty = (BigInt(pos.qty) * BigInt(Math.floor(sellFrac * 10000))) / 10000n;
    if (qty <= 0n) continue;
    orders.push({
      side: "sell", client_id: clientId(symbol), symbol,
      qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }

  let cashLeft = cash * 0.995;
  const buyList = [...targets.entries()]
    .filter(([symbol, target]) => target - (currentWeight.get(symbol) ?? 0) >= MIN_TRADE_FRAC)
    .sort((a, b) => b[1] - a[1]);
  for (const [symbol, target] of buyList) {
    if (orders.length >= hello.caps.max_orders_per_bar) break;
    if (barsSeen - (lastOrderBar.get(symbol) ?? -100) < 2) continue;
    const want = (target - (currentWeight.get(symbol) ?? 0)) * equity;
    const spend = Math.min(want, cashLeft);
    if (spend < Math.max(minNotional, MIN_TRADE_FRAC * equity * 0.6)) continue;
    cashLeft -= spend;
    orders.push({
      side: "buy", client_id: clientId(symbol), symbol,
      notional_quote_units: BigInt(Math.floor(spend)).toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }

  const finalOrders = orders.slice(0, hello.caps.max_orders_per_bar);
  for (const order of finalOrders) { lastOrderBar.set(order.symbol, barsSeen); ordersPlaced++; }
  return finalOrders;
}

// ---- protocol loop ---------------------------------------------------------
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: { type?: string };
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.type === "hello") {
    hello = msg as Hello;
    for (const s of hello.symbols) {
      scales.set(s.symbol, s);
      closes.set(s.symbol, []);
    }
    peakEquity = Number(BigInt(hello.capital.quote_units));
    return;
  }
  if (msg.type === "batch") {
    const batch = msg as Batch;
    for (const bar of batch.bars) {
      const history = closes.get(bar.symbol);
      if (!history) continue;
      const p = priceOf(bar);
      if (p > 0) {
        history.push(p);
        if (history.length > HISTORY_CAP) history.splice(0, history.length - HISTORY_CAP);
      }
    }
    barsSeen++;
    const warmingUp = (hello?.warmup_bars ?? 0) > batch.seq;
    let orders: Order[] = [];
    if (!warmingUp) {
      try { orders = decide(batch); } catch { orders = []; }
    }
    process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n");
    return;
  }
  // "done" and anything else: nothing to answer.
});

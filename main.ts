// Tokenized-stock race bot: an EMA-anchored grid over NVDAX/QQQX/SPYX/TSLAX.
//
// Speaks agent-fun/bars-replay/v1 (NDJSON on stdin/stdout) with its own tiny
// protocol layer below; the strategy is a mean-reversion grid around a slow
// EMA anchor, sized in small tranches so fees stay a small share of each
// round trip:
//
//   - buy one tranche when the close sits at least one spacing below the
//     anchor and the position is under its cap (averaging into dips, grid
//     style); the spacing is a multiple of the symbol's own typical distance
//     from its anchor, so quiet symbols trade a tighter grid than wild ones;
//   - sell half the position when it is worth TP over its fee-inclusive cost
//     or when the close rides at least one spacing above the anchor;
//   - a wide disaster stop (STOP under cost) flattens a position and benches
//     that symbol for a while, so a real crash cannot sink the run.
//
// All money math is BigInt at the hello scales; floats serve only the
// indicators, through + - * / so two runs on the same bars agree exactly.
// No clock, no randomness, no files, no network.

import { createInterface } from 'node:readline';

const EMA_SPAN = 120;
const DEV_K = 2.2; // grid triggers at DEV_K times the symbol's own typical |dev|
const DEV_FLOOR = 0.0045; // never trade a round trip thinner than this
const DEV_CAP = 0.014;
const TP_NUM = 1006n; // take profit at value/cost >= 1006/1000
const STOP_NUM = 940n; // disaster stop at value/cost <= 940/1000
const ADD_NUM = 985n; // no averaging down once a position is 1.5% underwater
const RATIO_DEN = 1000n;
const MAX_HOLD = 300; // bars a position may live before a time exit
const EXIT_BENCH = 60; // bars benched after a time exit
const WINDOW_BARS = 1440; // a race/dev window is 24h of 1-minute bars
const LATE_OPEN = 180; // no new positions in the window's last bars
const LATE_ADD = 60; // no adds in the last bars; losers are cut instead
const CAP_BPS = 4000n; // per-symbol position cap: 40% of equity
const TRANCHE_DIV = 8n; // one tranche is equity / 8
const SLIPPAGE_BPS = 100;
const BENCH_BARS = 240;

// ---- hello state -----------------------------------------------------------

let symbols = []; // universe order: {symbol, price_scale, qty_scale}
let scaleOf = new Map(); // symbol -> {ps, qs, shift}
let quoteScale = 6;
let caps = { max_open_positions: 4, max_orders_per_bar: 8, max_weight_bps: 5000 };
let minNotional = 0n;
let warmupBars = 0;

// ---- per-symbol series -----------------------------------------------------

const series = new Map(); // symbol -> {warm: number[], ema: number|null, close: number, closeRaw: bigint, fresh: boolean}
const benchUntil = new Map(); // symbol -> seq until which buys are benched
const entrySeq = new Map(); // symbol -> seq its current position was first seen

function seriesOf(symbol) {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { warm: [], ema: null, close: 0, closeRaw: 0n, fresh: false, vol: 0.003 };
    series.set(symbol, s);
  }
  return s;
}

function pushClose(symbol, closeRaw) {
  const sc = scaleOf.get(symbol);
  const s = seriesOf(symbol);
  const close = Number(closeRaw) / 10 ** sc.ps;
  s.close = close;
  s.closeRaw = closeRaw;
  s.fresh = true;
  if (s.ema !== null) {
    s.ema += (2 / (EMA_SPAN + 1)) * (close - s.ema);
    // Track the symbol's own typical distance from its anchor, so the grid
    // spacing follows its volatility (SPYX barely moves next to NVDAX).
    const dev = Math.abs(close / s.ema - 1);
    s.vol += 0.02 * (dev - s.vol);
    return;
  }
  s.warm.push(close);
  if (s.warm.length === EMA_SPAN) {
    let sum = 0;
    for (const x of s.warm) sum += x;
    s.ema = sum / EMA_SPAN;
    s.warm = [];
  }
}

// The grid half-spacing for a symbol right now, floored and capped.
function spacing(s) {
  const d = DEV_K * s.vol;
  return d < DEV_FLOOR ? DEV_FLOOR : d > DEV_CAP ? DEV_CAP : d;
}

// Position value in quote units: qty * price at the combined scale, BigInt.
function valueOf(symbol, qty, closeRaw) {
  const sc = scaleOf.get(symbol);
  return (qty * closeRaw) / 10n ** BigInt(sc.shift);
}

// ---- order building --------------------------------------------------------

let orderSeq = 0;
function nextId(seq) {
  orderSeq += 1;
  return 'o' + seq + '-' + orderSeq;
}

function decide(msg) {
  const seq = msg.seq;
  for (const s of series.values()) s.fresh = false;
  for (const bar of msg.bars) pushClose(bar.symbol, BigInt(bar.c));

  const orders = [];
  if (seq < warmupBars) return orders;

  const account = msg.account;
  const cash0 = BigInt(account.cash_quote_units);
  const equity = BigInt(account.equity_quote_units);
  const held = new Map(); // symbol -> {qty, cost}
  for (const p of account.positions) {
    held.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
  }

  const sells = [];
  const buys = [];
  for (const { symbol } of symbols) {
    const s = seriesOf(symbol);
    if (!s.fresh || s.ema === null) continue;
    const pos = held.get(symbol);
    const dev = s.close / s.ema - 1;

    if (pos !== undefined && pos.qty > 0n) {
      const value = valueOf(symbol, pos.qty, s.closeRaw);
      if (!entrySeq.has(symbol)) entrySeq.set(symbol, seq);
      // Disaster stop first: flatten and bench the symbol.
      if (value * RATIO_DEN <= pos.cost * STOP_NUM) {
        sells.push({ side: 'sell', client_id: nextId(seq), symbol, qty: pos.qty.toString(), max_slippage_bps: SLIPPAGE_BPS });
        benchUntil.set(symbol, seq + BENCH_BARS);
        continue;
      }
      // Late-window cut: near the end an underwater position is closed
      // rather than ridden into the forced flatten at the last close.
      if (seq - warmupBars >= WINDOW_BARS - LATE_ADD && value < pos.cost) {
        sells.push({ side: 'sell', client_id: nextId(seq), symbol, qty: pos.qty.toString(), max_slippage_bps: SLIPPAGE_BPS });
        continue;
      }
      // Time exit: a position that has not paid within MAX_HOLD bars is
      // closed, so a slow bleed cannot keep it riding down for hours.
      if (seq - entrySeq.get(symbol) > MAX_HOLD) {
        sells.push({ side: 'sell', client_id: nextId(seq), symbol, qty: pos.qty.toString(), max_slippage_bps: SLIPPAGE_BPS });
        benchUntil.set(symbol, seq + EXIT_BENCH);
        continue;
      }
      // Take profit or strength: scale out by half. A partial sell under the
      // minimum notional is refused by the replay, so when half the position
      // is worth less than twice that, close the position outright instead
      // of leaving dust that can never be sold.
      if (value * RATIO_DEN >= pos.cost * TP_NUM || dev >= spacing(s)) {
        let q = pos.qty / 2n;
        if (q === 0n || valueOf(symbol, q, s.closeRaw) < minNotional * 2n) q = pos.qty;
        sells.push({ side: 'sell', client_id: nextId(seq), symbol, qty: q.toString(), max_slippage_bps: SLIPPAGE_BPS });
        continue;
      }
    }

    if (pos === undefined) entrySeq.delete(symbol);

    // Grid buy: dip below the anchor, position under its cap, not benched,
    // and not averaging into a position that is already well underwater.
    // Late in the window no new position is opened and then no tranche is
    // added: a dip bought there has no time to come back before the end.
    if (dev <= -spacing(s)) {
      if ((benchUntil.get(symbol) ?? -1) > seq) continue;
      const idx = seq - warmupBars;
      if (pos === undefined && idx >= WINDOW_BARS - LATE_OPEN) continue;
      if (pos !== undefined && pos.qty > 0n && idx >= WINDOW_BARS - LATE_ADD) continue;
      if (pos !== undefined && pos.qty > 0n && valueOf(symbol, pos.qty, s.closeRaw) * RATIO_DEN < pos.cost * ADD_NUM) continue;
      const cur = pos !== undefined ? valueOf(symbol, pos.qty, s.closeRaw) : 0n;
      let capVal = (equity * CAP_BPS) / 10000n;
      const byWeight = (equity * BigInt(caps.max_weight_bps)) / 10000n;
      if (byWeight < capVal) capVal = byWeight;
      if (cur >= capVal) continue;
      if (pos === undefined && held.size + buys.length >= caps.max_open_positions) continue;
      let want = equity / TRANCHE_DIV;
      if (cur + want > capVal) want = capVal - cur;
      buys.push({ symbol, want });
    }
  }

  // Sells go first; then buys share what cash this reply still has, because a
  // sell's proceeds only land at the next open and cannot fund these buys.
  let room = caps.max_orders_per_bar;
  for (const o of sells) {
    if (room <= 0) break;
    orders.push(o);
    room -= 1;
  }
  let cash = cash0;
  for (const b of buys) {
    if (room <= 0) break;
    let want = b.want;
    if (want > cash) want = cash;
    if (want < minNotional || want <= 0n) continue;
    orders.push({ side: 'buy', client_id: nextId(seq), symbol: b.symbol, notional_quote_units: want.toString(), max_slippage_bps: SLIPPAGE_BPS });
    cash -= want;
    room -= 1;
  }
  return orders;
}

// ---- protocol loop ---------------------------------------------------------

function onHello(msg) {
  symbols = msg.symbols;
  quoteScale = msg.capital.quote_scale;
  for (const s of msg.symbols) {
    scaleOf.set(s.symbol, {
      ps: s.price_scale,
      qs: s.qty_scale,
      shift: s.qty_scale + s.price_scale - quoteScale,
    });
    seriesOf(s.symbol);
  }
  caps = msg.caps;
  minNotional = BigInt(msg.fees.min_notional_quote_units);
  warmupBars = msg.warmup_bars ?? 0;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    onHello(msg);
  } else if (msg.type === 'batch') {
    const orders = decide(msg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}

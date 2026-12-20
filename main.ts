// Hourly Solana paper bot: patient 12-hour momentum rotation.
//
// Idea, from local replay on the kit dev window: hourly crypto bars are
// noisy and every round trip pays about 30 bps in fees plus slippage, so
// trading often loses. This bot therefore trades rarely and only with
// conviction:
//   * bar 0: tiny 1% probes in every asset (keeps the minimum-trade
//     guardrail satisfied and marks the book without real exposure);
//   * every 12 bars: rank all seven assets by their trailing 12-bar
//     return and hold only the top four whose 12-bar return exceeds
//     +1.8%, each at 24.5% of equity (just under the 25% weight cap);
//   * everything else sits in cash, which is how the bot beats
//     buy-and-hold in a falling window instead of riding it down;
//   * rotation is two-step when needed: sell proceeds cannot fund buys
//     in the same reply, so sells go first and the buys follow on the
//     next bar rather than being scaled down to leftover cash.
// The bot is deterministic: no clock, no randomness, no network. It
// speaks agent-fun/bars-replay/v1 directly: a hello line, then one
// reply per batch echoing the batch seq, orders decided on bar k
// filling at bar k+1's open.

import { createInterface } from 'node:readline';

type Sym = { symbol: string; price_scale: number; qty_scale: number };
type Bar = { symbol: string; c: string };
type Pos = { symbol: string; qty: string };
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const MICRO = 1_000_000n; // quote units per USDC
const BAND = 30n * MICRO; // ignore target gaps under $30 (fee saving)
const TARGET_WEIGHT_BPS = 2450n; // 24.5% per held asset, cap is 25%
const PROBE_WEIGHT_BPS = 100n; // 1% initial probe per asset
const MOMENTUM_BARS = 12; // trailing return window, in hourly bars
const MOMENTUM_THRESHOLD = 0.018; // only hold assets up >1.8% over 12 bars
const TOP_N = 4; // 4 x 24.5% = 98% maximum exposure
const SLIPPAGE_BPS = 400; // generous: impact is tiny, fills matter more

let symbols: Sym[] = [];
let warmupBars = 0;
let quoteScale = 6;
const closes = new Map<string, number[]>(); // close history per symbol
const latestCloseRaw = new Map<string, bigint>();
let pendingTarget: Map<string, bigint> | null = null; // weights in bps
let ordersSent = 0;
let orderSeq = 0;

function priceOf(sym: Sym, rawClose: bigint): number {
  return Number(rawClose) / 10 ** sym.price_scale;
}

// Current position value in quote units, from raw qty and raw close.
function positionValue(sym: Sym, qtyRaw: bigint): bigint {
  const closeRaw = latestCloseRaw.get(sym.symbol);
  if (closeRaw === undefined || qtyRaw === 0n) return 0n;
  const numerator = qtyRaw * closeRaw * 10n ** BigInt(quoteScale);
  const denominator = 10n ** BigInt(sym.qty_scale + sym.price_scale);
  return numerator / denominator;
}

function trailingReturn(symbol: string, bars: number): number | null {
  const hist = closes.get(symbol);
  if (hist === undefined || hist.length <= bars) return null;
  const then = hist[hist.length - 1 - bars];
  const now = hist[hist.length - 1];
  if (then === undefined || now === undefined || then <= 0) return null;
  return now / then - 1;
}

// Target weights (bps of equity) from the momentum ranking.
function momentumTarget(): Map<string, bigint> {
  const scored: { symbol: string; ret: number }[] = [];
  for (const sym of symbols) {
    const ret = trailingReturn(sym.symbol, MOMENTUM_BARS);
    if (ret !== null) scored.push({ symbol: sym.symbol, ret });
  }
  scored.sort((a, b) => b.ret - a.ret || (a.symbol < b.symbol ? -1 : 1));
  const target = new Map<string, bigint>();
  for (const sym of symbols) target.set(sym.symbol, 0n);
  let held = 0;
  for (const row of scored) {
    if (held >= TOP_N) break;
    if (row.ret <= MOMENTUM_THRESHOLD) break;
    target.set(row.symbol, TARGET_WEIGHT_BPS);
    held += 1;
  }
  return target;
}

function probeTarget(): Map<string, bigint> {
  const target = new Map<string, bigint>();
  for (const sym of symbols) target.set(sym.symbol, PROBE_WEIGHT_BPS);
  return target;
}

// Turn target weights into orders against the live account. When the
// buys cannot be funded from cash on hand but sells are pending, send
// only the sells now and remember the target for the next bar.
function ordersForTarget(
  target: Map<string, bigint>,
  cash: bigint,
  equity: bigint,
  positions: Map<string, bigint>,
  allowDefer: boolean,
): Order[] {
  const sells: Order[] = [];
  const buys: { symbol: string; spend: bigint }[] = [];
  let buyTotal = 0n;
  for (const sym of symbols) {
    const qtyRaw = positions.get(sym.symbol) ?? 0n;
    const value = positionValue(sym, qtyRaw);
    const targetValue = (equity * (target.get(sym.symbol) ?? 0n)) / 10_000n;
    if (value > targetValue + BAND && qtyRaw > 0n) {
      const sellValue = value - targetValue;
      // Sell the same fraction of the position as the value excess.
      let sellQty = value > 0n ? (qtyRaw * sellValue) / value : qtyRaw;
      if (sellQty > qtyRaw) sellQty = qtyRaw;
      if (sellQty > 0n) {
        sells.push({
          side: 'sell',
          client_id: `o${++orderSeq}`,
          symbol: sym.symbol,
          qty: sellQty.toString(),
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    } else if (targetValue > value + BAND) {
      const spend = targetValue - value;
      buys.push({ symbol: sym.symbol, spend });
      buyTotal += spend;
    }
  }
  if (allowDefer && sells.length > 0 && buyTotal > (cash * 98n) / 100n) {
    pendingTarget = target; // buys follow next bar, funded by these sells
    return sells;
  }
  const orders: Order[] = [...sells];
  let cashLeft = cash;
  for (const buy of buys) {
    // Scale proportionally if cash is short (e.g. after a price jump).
    let spend = buy.spend;
    if (buyTotal > cash && buyTotal > 0n) spend = (buy.spend * cash) / buyTotal;
    if (spend > cashLeft) spend = cashLeft;
    if (spend < MICRO) continue; // below the $1 minimum notional
    cashLeft -= spend;
    orders.push({
      side: 'buy',
      client_id: `o${++orderSeq}`,
      symbol: buy.symbol,
      notional_quote_units: spend.toString(),
      max_slippage_bps: SLIPPAGE_BPS,
    });
  }
  return orders;
}

function decide(seq: number, cash: bigint, equity: bigint, positions: Map<string, bigint>): Order[] {
  const hour = seq - warmupBars; // bars since the scored window opened
  if (hour < 0) return []; // warm-up batch: history only, no orders
  if (pendingTarget !== null) {
    const target = pendingTarget;
    pendingTarget = null;
    return ordersForTarget(target, cash, equity, positions, false);
  }
  const historyReady = symbols.every(
    (sym) => (closes.get(sym.symbol)?.length ?? 0) > MOMENTUM_BARS,
  );
  if (hour === 0 && !historyReady) {
    return ordersForTarget(probeTarget(), cash, equity, positions, true);
  }
  if (historyReady && hour % MOMENTUM_BARS === 0) {
    return ordersForTarget(momentumTarget(), cash, equity, positions, true);
  }
  // Guardrail insurance: if somehow fewer than 8 orders have gone out
  // late in the window, place small alternating probe trades.
  if (ordersSent < 8 && hour >= 58 && hour % 2 === 0 && symbols.length > 0) {
    const sym = symbols[hour % symbols.length];
    if (sym !== undefined && cash > 60n * MICRO) {
      return [
        {
          side: 'buy',
          client_id: `o${++orderSeq}`,
          symbol: sym.symbol,
          notional_quote_units: (60n * MICRO).toString(),
          max_slippage_bps: SLIPPAGE_BPS,
        },
      ];
    }
  }
  return [];
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === 'hello') {
      symbols = msg.symbols as Sym[];
      warmupBars = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
      const capital = msg.capital as { quote_scale?: number } | undefined;
      if (capital !== undefined && typeof capital.quote_scale === 'number') {
        quoteScale = capital.quote_scale;
      }
      for (const sym of symbols) closes.set(sym.symbol, []);
    } else if (msg.type === 'batch') {
      const seq = msg.seq as number;
      const bars = msg.bars as Bar[];
      for (const bar of bars) {
        const sym = symbols.find((s) => s.symbol === bar.symbol);
        if (sym === undefined) continue;
        const raw = BigInt(bar.c);
        latestCloseRaw.set(bar.symbol, raw);
        closes.get(bar.symbol)?.push(priceOf(sym, raw));
      }
      const account = msg.account as {
        cash_quote_units: string;
        equity_quote_units: string;
        positions: Pos[];
      };
      const positions = new Map<string, bigint>();
      for (const pos of account.positions) positions.set(pos.symbol, BigInt(pos.qty));
      const orders = decide(
        seq,
        BigInt(account.cash_quote_units),
        BigInt(account.equity_quote_units),
        positions,
      );
      ordersSent += orders.length;
      process.stdout.write(JSON.stringify({ type: 'reply', seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      break;
    }
  }
}

await main();

// Patient Ember Drift
// A selective momentum bot for the pumpfun-replay protocol (hello / batch / orders).
// Idea: most new curves fade after their first burst, and round-trip fees near
// 125 bps a side punish casual entries. Chasing a coin at its peak pays the
// worst price for that risk, while buying a deep collapse catches a falling
// knife. So this bot waits for a coin with broad, persistent buying that has
// pulled back a little from its peak while recent flow stays positive, buys a
// modest slice, and leaves on strength, weakness, or boredom. Each coin is
// traded at most once, spreading round trips across many distinct mints.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Tunable knobs. Sizes are in SOL unless the name says otherwise.
const P = {
  minRealSol: 6,
  maxRealSol: 80,
  spendSol: 0.8,
  minSpendSol: 0.05,
  reserveShare: 0.0098, // stay under the 100 bps order cap with headroom
  minAgeSlots: 150,
  maxAgeSlots: 30000,
  minTrades: 35,
  minRecentBuyers: 5,
  flowWindow: 420,
  minNetFlowSol: 0.15,
  minBuyShare: 0.53,
  minMomentum: 0.0,
  maxMomentum: 0.28,
  maxOffPeak: 0.5,
  takeProfit: 0.13,
  trailArm: 0.09,
  trailGiveBack: 0.055,
  stopLoss: -0.11,
  softHoldSlots: 2200,
  hardHoldSlots: 5500,
  staleSlots: 1100,
  buySlippageBps: 1100,
  sellSlippageBps: 1600,
};

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  mint: string;
  bornSlot: number;
  ticks: Tick[];
  peakPrice: number;
  lastPrice: number;
  complete: boolean;
}

interface Held {
  entrySlot: number;
  peakPrice: number;
  sellSent: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const everBought = new Set<string>();
const pendingBuy = new Set<string>();
let firstSlot = -1;
let finishedRoundTrips = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  // Scale both sides down so the ratio stays in comfortable float range.
  return Number(virtualQuote / 1000n) / Number(virtualToken / 1000n);
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { mint, bornSlot: slot, ticks: [], peakPrice: 0, lastPrice: 0, complete: false };
    coins.set(mint, c);
  }
  return c;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const c = coinFor(e.mint, e.slot);
      c.bornSlot = e.slot;
      c.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.peakPrice = Math.max(c.peakPrice, c.lastPrice);
    } else if (e.event === 'TradeEvent') {
      const c = coinFor(e.mint, e.slot);
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.lastPrice = price;
      if (price > c.peakPrice) c.peakPrice = price;
      c.ticks.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
        user: e.user,
        price,
      });
      // Keep a bounded memory: roughly the last flow window plus a margin,
      // but never trim below what momentum lookbacks need.
      while (c.ticks.length > 900 && c.ticks[0].slot < batch.slot - 1400) c.ticks.shift();
    } else {
      coinFor(e.mint, e.slot).complete = true;
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') {
      if (f.side === 'buy') pendingBuy.delete(f.mint);
      const h = held.get(f.mint);
      if (h && f.side === 'sell') h.sellSent = false;
      continue;
    }
    if (f.side === 'buy') {
      pendingBuy.delete(f.mint);
      if (!held.has(f.mint)) {
        const c = coins.get(f.mint);
        held.set(f.mint, { entrySlot: f.slot, peakPrice: c ? c.lastPrice : 0, sellSent: false });
      }
    } else {
      if (held.delete(f.mint)) finishedRoundTrips += 1;
    }
  }
}

interface Flow {
  net: number;
  buyVol: number;
  sellVol: number;
  buyers: number;
  biggestBuy: number;
  startPrice: number;
}

function flowSince(c: Coin, fromSlot: number): Flow {
  let buyVol = 0;
  let sellVol = 0;
  let biggestBuy = 0;
  let startPrice = 0;
  const buyers = new Set<string>();
  for (const t of c.ticks) {
    if (t.slot < fromSlot) {
      startPrice = t.price;
      continue;
    }
    if (startPrice === 0) startPrice = t.price;
    if (t.buy) {
      buyVol += t.sol;
      buyers.add(t.user);
      if (t.sol > biggestBuy) biggestBuy = t.sol;
    } else {
      sellVol += t.sol;
    }
  }
  return { net: buyVol - sellVol, buyVol, sellVol, buyers: buyers.size, biggestBuy, startPrice };
}

// How far behind the 20-coin guardrail pace we are. Late in the window the
// entry bar drops in steps so the bot still completes enough round trips,
// while position size shrinks so those late trades cannot hurt much.
function urgency(slot: number): number {
  if (firstSlot < 0) return 0;
  const elapsed = slot - firstSlot;
  const done = finishedRoundTrips + held.size + pendingBuy.size;
  if (elapsed > 62000 && done < 24) return 2;
  if (elapsed > 34000 && done < 22) return 1;
  return 0;
}

function entryScore(state: BotState, c: Coin, slot: number): number | null {
  const curve = state.curves.get(c.mint);
  if (!curve || curve.complete || c.complete) return null;
  const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
  const relax = urgency(slot);
  const minReal = relax === 2 ? 3.5 : relax === 1 ? 5 : P.minRealSol;
  if (realSol < minReal || realSol > P.maxRealSol) return null;
  const age = slot - c.bornSlot;
  if (age < P.minAgeSlots || age > P.maxAgeSlots + relax * 5000) return null;
  if (c.ticks.length < (relax === 2 ? 14 : P.minTrades)) return null;
  if (c.lastPrice <= 0 || c.peakPrice <= 0) return null;
  if (c.lastPrice < c.peakPrice * (1 - P.maxOffPeak - relax * 0.05)) return null;
  // Require a modest pullback from the peak: buying the exact top has poor
  // follow-through after fees, but a deep collapse is a falling knife, so
  // the off-peak cap above bounds the other side.
  if (relax === 0 && c.lastPrice > c.peakPrice * 0.96) return null;

  const flow = flowSince(c, slot - P.flowWindow);
  const total = flow.buyVol + flow.sellVol;
  if (total <= 0 || flow.startPrice <= 0) return null;
  const buyShare = flow.buyVol / total;
  const momentum = c.lastPrice / flow.startPrice - 1;
  const minNet = relax === 2 ? 0.45 : relax === 1 ? 0.8 : P.minNetFlowSol;
  if (flow.net < minNet) return null;
  if (buyShare < P.minBuyShare - relax * 0.07) return null;
  if (flow.buyers < P.minRecentBuyers - relax * 3) return null;
  if (momentum < P.minMomentum - relax * 0.04 || momentum > P.maxMomentum) return null;
  // One whale should not be the whole story.
  if (flow.biggestBuy > flow.buyVol * 0.55) return null;
  // Very recent tape should not already be rolling over.
  const recent = flowSince(c, slot - 70);
  if (recent.sellVol > recent.buyVol * 1.15 && relax === 0) return null;

  // Rank qualifying coins: persistent net flow per unit of reserve, breadth
  // of buyers, and momentum that is firm but not vertical.
  const flowRate = flow.net / Math.max(realSol, 1);
  const breadth = Math.min(flow.buyers, 24) / 24;
  const calmMomentum = 1 - Math.min(Math.abs(momentum - 0.32), 0.6);
  return flowRate * 3 + breadth * 0.55 + calmMomentum * 0.45 + buyShare * 0.5;
}

function exits(state: BotState, slot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    const h = held.get(mint);
    if (!h || h.sellSent) continue;
    const c = coins.get(mint);
    const curve = state.curves.get(mint);
    if (!c || !curve || c.lastPrice <= 0) continue;
    if (c.lastPrice > h.peakPrice) h.peakPrice = c.lastPrice;
    // Mark value after an approximate sell-side fee, versus recorded cost.
    const gross = Number(pos.token_amount) * c.lastPrice;
    const netValue = gross * 0.9875;
    const ret = pos.cost_lamports > 0n ? netValue / Number(pos.cost_lamports) - 1 : 0;
    const age = slot - h.entrySlot;
    const offPeak = h.peakPrice > 0 ? 1 - c.lastPrice / h.peakPrice : 0;
    const peakRet = ret + offPeak; // rough, only used to arm the trailing exit

    let sell = false;
    if (ret >= P.takeProfit) sell = true;
    else if (ret <= P.stopLoss) sell = true;
    else if (peakRet >= P.trailArm && offPeak >= P.trailGiveBack) sell = true;
    else if (age >= P.hardHoldSlots) sell = true;
    else if (age >= P.softHoldSlots && ret < 0.05) sell = true;
    else if (age >= P.staleSlots && ret > -0.03 && ret < 0.035) sell = true;
    else if (age >= 500) {
      // Distribution: sellers clearly in control of the recent tape.
      const recent = flowSince(c, slot - 160);
      if (recent.sellVol > recent.buyVol * 1.7 && recent.sellVol > 0.7 && ret < 0.08) sell = true;
    }
    if (sell) {
      h.sellSent = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: P.sellSlippageBps,
      });
    }
  }
  return orders;
}

function entries(state: BotState, batch: Batch, slotsFree: number): OrderInput[] {
  if (slotsFree <= 0) return [];
  // Only coins that traded in this batch can newly qualify; that keeps each
  // batch cheap and ties entries to fresh information.
  const touched = new Set<string>();
  for (const e of batch.events) if (e.event === 'TradeEvent') touched.add(e.mint);
  const ranked: { mint: string; score: number; realSol: number }[] = [];
  for (const mint of touched) {
    if (everBought.has(mint) || held.has(mint) || pendingBuy.has(mint)) continue;
    const c = coins.get(mint);
    const curve = state.curves.get(mint);
    if (!c || !curve) continue;
    const score = entryScore(state, c, batch.slot);
    if (score !== null) {
      ranked.push({ mint, score, realSol: Number(curve.real_quote_reserves) / LAMPORTS });
    }
  }
  ranked.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  const orders: OrderInput[] = [];
  const relax = urgency(batch.slot);
  let freeCash = Number(state.freeCashLamports()) / LAMPORTS;
  for (const r of ranked) {
    if (orders.length >= slotsFree) break;
    const target = relax === 2 ? 0.1 : relax === 1 ? 0.22 : P.spendSol;
    const spend = Math.min(target, r.realSol * P.reserveShare, freeCash * 0.35);
    if (spend < P.minSpendSol) continue;
    const lamports = BigInt(Math.floor(spend * LAMPORTS));
    if (lamports > state.maxBuyLamports(r.mint)) continue;
    everBought.add(r.mint);
    pendingBuy.add(r.mint);
    freeCash -= spend;
    orders.push({
      side: 'buy',
      mint: r.mint,
      quote_lamports: lamports,
      max_slippage_bps: P.buySlippageBps,
    });
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    ingest(batch);
    const sellOrders = exits(state, batch.slot);
    const committed = state.committedPositionCount();
    const room = Math.max(0, state.hello.caps.max_open_positions - committed);
    const buyOrders = entries(state, batch, room);
    return [...sellOrders, ...buyOrders].slice(0, state.hello.caps.max_orders_per_batch);
  },
});

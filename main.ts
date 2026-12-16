// Pump.fun 6H paper-trading bot (agent-fun/replay/v2).
// Paper only: it answers the harness replay protocol on stdin/stdout and
// never touches a wallet, the network, or real money.
//
// Idea: most new pump.fun coins die, but a minority show broad, persistent
// buying (many distinct buyers, buy volume dominating sells, price rising
// steadily rather than in one vertical candle). We buy only that pattern,
// in small size capped by the curve's real reserve, hold at most five
// positions, and exit on a trailing stop, a hard stop, fading flow, or a
// time stop. Each coin is traded at most once, which also keeps the
// distinct-mints guardrail honest. Everything is deterministic: no clock,
// no randomness, ties broken by mint address.

import { createInterface } from "node:readline";

const LAMPORTS = 1e9;

// ---- strategy parameters (SOL unless noted) ----
const MIN_REAL_RESERVE = 7;        // curve must hold at least this much real SOL
const MAX_REAL_RESERVE = 55;       // avoid late-curve coins near completion
const MIN_PRICE_MULT = 1.15;       // vs first price we saw for the coin
const MAX_PRICE_MULT = 2.3;        // do not chase an already-vertical coin
const MIN_RECENT_BUY = 2.0;        // decayed recent buy volume
const MIN_BUY_SHARE = 0.75;        // buy / (buy + sell), decayed
const MIN_DISTINCT_BUYERS = 8;     // distinct buyers in the recent window
const MAX_BUYER_SHARE = 0.45;      // no single wallet dominating recent buys
const MIN_TRADES = 16;
const MAX_PULLBACK = 0.97;         // buy a dip: price at most 97% of its peak
const MIN_MOMENTUM = 0.08;         // price gain over ~500 slots
const MAX_BURST = 0.45;            // max price gain over ~120 slots (chase guard)
const SIZE_BPS_OF_RESERVE = 70;    // order size, bps of real reserve (cap: 100)
const MIN_ORDER = 0.02;            // above the 0.01 SOL round-trip guardrail
const MAX_ORDER = 0.32;
const MAX_OPEN_COST = 1.5;         // total cost of open positions
const CASH_FLOOR = 7.5;            // keep most of the 10 SOL in cash
const TAKE_TRAIL_ARM = 0.12;       // trailing stop arms after +12%
const TRAIL_DROP = 0.08;           // sell if 8% below the peak once armed
const HARD_TAKE = 0.55;            // sell outright at +55%
const STOP_LOSS = -0.12;
const MAX_HOLD_SLOTS = 4200;       // ~15 min at dev-window slot rate
const STALE_SLOTS = 1400;          // no progress for this long -> leave
const FLOW_EXIT_SHARE = 0.45;      // recent buy share below this -> leave
const DECAY_HALF_LIFE = 420;       // slots, for recent-flow aggregates
const BUYER_WINDOW = 1400;         // slots a buyer stays "recent"
const MAX_ORDERS_PER_BATCH = 16;

interface Coin {
  mint: string;
  creator: string;
  firstSlot: number;
  firstPrice: number;
  price: number;
  peakPrice: number;
  realReserve: number;
  trades: number;
  recentBuy: number;
  recentSell: number;
  flowSlot: number;
  buyers: Map<string, number>;    // user -> last buy slot
  buyerVol: Map<string, number>;  // user -> decayed buy volume
  creatorSold: number;
  complete: boolean;
  snaps: { slot: number; price: number }[];
  lastSnapSlot: number;
}

interface Position {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  lastProgressSlot: number;
}

const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
const traded = new Set<string>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
let orderSeq = 0;
let firstBatchSlot = -1;
let maxOpen = 5;
let maxOrderBps = 100;

function decay(c: Coin, slot: number): void {
  if (slot <= c.flowSlot) return;
  const f = Math.pow(0.5, (slot - c.flowSlot) / DECAY_HALF_LIFE);
  c.recentBuy *= f;
  c.recentSell *= f;
  for (const [u, v] of c.buyerVol) {
    const nv = v * f;
    if (nv < 0.001) c.buyerVol.delete(u); else c.buyerVol.set(u, nv);
  }
  c.flowSlot = slot;
}

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, creator: "", firstSlot: slot, firstPrice: 0, price: 0, peakPrice: 0,
      realReserve: 0, trades: 0, recentBuy: 0, recentSell: 0, flowSlot: slot,
      buyers: new Map(), buyerVol: new Map(), creatorSold: 0,
      complete: false, snaps: [], lastSnapSlot: -1e9,
    };
    coins.set(mint, c);
  }
  return c;
}

function setPrice(c: Coin, slot: number, vQuote: number, vToken: number, realQuote: number): void {
  if (vToken <= 0 || vQuote <= 0) return;
  c.price = vQuote / vToken;
  if (c.price > c.peakPrice) c.peakPrice = c.price;
  c.realReserve = realQuote;
  if (c.firstPrice === 0) { c.firstPrice = c.price; c.firstSlot = slot; }
  if (slot - c.lastSnapSlot >= 60) {
    c.snaps.push({ slot, price: c.price });
    if (c.snaps.length > 40) c.snaps.shift();
    c.lastSnapSlot = slot;
  }
}

function priceAgo(c: Coin, slot: number, ago: number): number {
  let best = 0;
  for (const s of c.snaps) {
    if (s.slot <= slot - ago) best = s.price; else break;
  }
  return best;
}

function onEvent(ev: any, slot: number): void {
  if (!ev || typeof ev.mint !== "string") return;
  const c = getCoin(ev.mint, slot);
  if (ev.event === "CreateEvent") {
    if (typeof ev.creator === "string") c.creator = ev.creator;
    setPrice(c, slot, Number(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves) / LAMPORTS,
      Number(ev.virtual_token_reserves), Number(ev.real_quote_reserves ?? 0) / LAMPORTS);
    return;
  }
  if (ev.event === "CompleteEvent") { c.complete = true; return; }
  if (ev.event !== "TradeEvent") return;
  if (typeof ev.creator === "string" && ev.creator) c.creator = ev.creator;
  setPrice(c, slot, Number(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves) / LAMPORTS,
    Number(ev.virtual_token_reserves), Number(ev.real_quote_reserves ?? ev.real_sol_reserves) / LAMPORTS);
  decay(c, slot);
  const sol = Number(ev.sol_amount) / LAMPORTS;
  c.trades++;
  if (ev.is_buy) {
    c.recentBuy += sol;
    if (typeof ev.user === "string") {
      c.buyers.set(ev.user, slot);
      c.buyerVol.set(ev.user, (c.buyerVol.get(ev.user) ?? 0) + sol);
    }
  } else {
    c.recentSell += sol;
    if (ev.user && ev.user === c.creator) c.creatorSold += sol;
  }
}

function distinctBuyers(c: Coin, slot: number): number {
  let n = 0;
  for (const [u, s] of c.buyers) {
    if (slot - s <= BUYER_WINDOW) n++; else c.buyers.delete(u);
  }
  return n;
}

function entryScore(c: Coin, slot: number): number {
  // Returns -1 when the coin does not qualify, else a ranking score.
  if (c.complete || c.price <= 0 || c.firstPrice <= 0) return -1;
  if (traded.has(c.mint) || pendingBuy.has(c.mint) || positions.has(c.mint)) return -1;
  if (c.realReserve < MIN_REAL_RESERVE || c.realReserve > MAX_REAL_RESERVE) return -1;
  const mult = c.price / c.firstPrice;
  if (mult < MIN_PRICE_MULT || mult > MAX_PRICE_MULT) return -1;
  // Buy the pullback inside an uptrend, not the local top: with 2-slot
  // latency and ~2.5% round-trip fees, chasing the high rarely pays.
  if (c.peakPrice > 0 && c.price > c.peakPrice * MAX_PULLBACK) return -1;
  if (c.trades < MIN_TRADES) return -1;
  decay(c, slot);
  if (c.recentBuy < MIN_RECENT_BUY) return -1;
  const share = c.recentBuy / (c.recentBuy + c.recentSell + 1e-9);
  if (share < MIN_BUY_SHARE) return -1;
  if (distinctBuyers(c, slot) < MIN_DISTINCT_BUYERS) return -1;
  let top = 0;
  for (const v of c.buyerVol.values()) if (v > top) top = v;
  if (top / (c.recentBuy + 1e-9) > MAX_BUYER_SHARE) return -1;
  if (c.creatorSold > 0.5) return -1;
  const ago = priceAgo(c, slot, 500);
  if (ago > 0 && c.price / ago - 1 < MIN_MOMENTUM) return -1;
  const burstAgo = priceAgo(c, slot, 120);
  if (burstAgo > 0 && c.price / burstAgo - 1 > MAX_BURST) return -1;
  // Prefer broad flow and a healthy (not extreme) multiple.
  return share * 2 + Math.min(c.recentBuy, 6) / 6 + Math.min(mult, 2) / 4;
}

interface Order { side: string; client_id: string; mint: string; quote_lamports?: string; token_amount?: string; max_slippage_bps: number }

function decide(msg: any): Order[] {
  const slot: number = msg.slot ?? 0;
  if (firstBatchSlot < 0) firstBatchSlot = slot;
  const orders: Order[] = [];

  for (const f of msg.fills ?? []) {
    if (f.side === "buy") pendingBuy.delete(f.mint);
    if (f.side === "sell") pendingSell.delete(f.mint);
    if (f.status === "filled" && f.side === "buy") traded.add(f.mint);
  }
  const touched = new Set<string>();
  for (const ev of msg.events ?? []) { onEvent(ev, slot); if (ev?.mint) touched.add(ev.mint); }
  for (const m of msg.marks ?? []) {
    const c = getCoin(m.mint, slot);
    setPrice(c, slot, Number(m.virtual_quote_reserves) / LAMPORTS,
      Number(m.virtual_token_reserves), Number(m.real_quote_reserves) / LAMPORTS);
  }

  const acct = msg.account ?? { cash_lamports: "0", positions: [] };
  const cash = Number(acct.cash_lamports) / LAMPORTS;
  const held = new Map<string, { tokens: string; cost: number }>();
  for (const p of acct.positions ?? []) {
    held.set(p.mint, { tokens: String(p.token_amount), cost: Number(p.cost_lamports) / LAMPORTS });
    if (!positions.has(p.mint)) {
      const c = coins.get(p.mint);
      positions.set(p.mint, {
        entrySlot: slot, entryPrice: c && c.price > 0 ? c.price : 0,
        peakPrice: c ? c.price : 0, lastProgressSlot: slot,
      });
    }
  }
  for (const mint of [...positions.keys()]) if (!held.has(mint)) positions.delete(mint);

  // ---- exits first ----
  let openCost = 0;
  for (const h of held.values()) openCost += h.cost;
  for (const [mint, h] of held) {
    const pos = positions.get(mint)!;
    const c = coins.get(mint);
    if (!c || c.price <= 0 || pendingSell.has(mint)) continue;
    if (pos.entryPrice <= 0) pos.entryPrice = c.price;
    if (c.price > pos.peakPrice) { pos.peakPrice = c.price; pos.lastProgressSlot = slot; }
    const ret = c.price / pos.entryPrice - 1;
    const peakRet = pos.peakPrice / pos.entryPrice - 1;
    decay(c, slot);
    const share = c.recentBuy / (c.recentBuy + c.recentSell + 1e-9);
    const heldSlots = slot - pos.entrySlot;
    const exit =
      c.complete ||
      ret <= STOP_LOSS ||
      ret >= HARD_TAKE ||
      (peakRet >= TAKE_TRAIL_ARM && c.price <= pos.peakPrice * (1 - TRAIL_DROP)) ||
      heldSlots >= MAX_HOLD_SLOTS ||
      (heldSlots >= STALE_SLOTS && ret < 0.04 && slot - pos.lastProgressSlot >= STALE_SLOTS) ||
      (heldSlots >= 400 && share < FLOW_EXIT_SHARE && ret < 0.06) ||
      c.creatorSold > 1.0;
    if (exit && orders.length < MAX_ORDERS_PER_BATCH) {
      orders.push({
        side: "sell", client_id: `s${orderSeq++}`, mint,
        token_amount: h.tokens, max_slippage_bps: 900,
      });
      pendingSell.add(mint);
      openCost -= h.cost;
    }
  }

  // ---- entries ----
  const slotsFree = maxOpen - held.size - pendingBuy.size;
  if (slotsFree > 0 && cash > CASH_FLOOR && openCost < MAX_OPEN_COST) {
    // Only coins with fresh activity this batch can newly qualify; this
    // keeps per-batch work proportional to the batch, not the universe.
    const cands: { c: Coin; score: number }[] = [];
    for (const mint of touched) {
      const c = coins.get(mint);
      if (!c) continue;
      const s = entryScore(c, slot);
      if (s >= 0) cands.push({ c, score: s });
    }
    cands.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
    let toBuy = Math.min(slotsFree, MAX_ORDERS_PER_BATCH - orders.length);
    for (const { c } of cands) {
      if (toBuy <= 0) break;
      const capSol = (c.realReserve * Math.min(SIZE_BPS_OF_RESERVE, maxOrderBps)) / 10000;
      const size = Math.min(MAX_ORDER, capSol, MAX_OPEN_COST - openCost, cash - CASH_FLOOR);
      if (size < MIN_ORDER) continue;
      orders.push({
        side: "buy", client_id: `b${orderSeq++}`, mint: c.mint,
        quote_lamports: String(Math.floor(size * LAMPORTS)), max_slippage_bps: 700,
      });
      pendingBuy.add(c.mint);
      traded.add(c.mint);
      openCost += size;
      toBuy--;
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t) return;
  let msg: any;
  try { msg = JSON.parse(t); } catch { return; }
  if (msg.type === "hello") {
    if (msg.caps) {
      if (Number.isInteger(msg.caps.max_open_positions)) maxOpen = msg.caps.max_open_positions;
      if (Number.isInteger(msg.caps.max_order_bps_of_real_reserve)) maxOrderBps = msg.caps.max_order_bps_of_real_reserve;
    }
    return;
  }
  if (msg.type === "batch") {
    let orders: Order[] = [];
    try { orders = decide(msg); } catch { orders = []; }
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    return;
  }
  // "done" needs no reply.
});

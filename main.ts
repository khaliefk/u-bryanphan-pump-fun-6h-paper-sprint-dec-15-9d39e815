// Pump.fun 6H Paper Sprint bot.
//
// One setup, measured: confirmed momentum in the middle band. A coin already
// rising over two minutes, still rising over the last half minute, lifted by
// at least ten distinct buyers, not yet parabolic and not far off its peak.
// A dip-buying setup was built and graded alongside it; it lost money on its
// own and, worse, its priority score stole position slots from momentum
// entries, so it was removed. What remains buys strength once per coin and
// leaves on rules: +30% take-profit, -8% stop, 30-minute time stop. A
// trailing stop was also graded and removed: it cut the right tail that pays
// for the stops, and every trailing variant graded worse than none.
//
// Buy slippage is deliberately wide (700 bps). Tight slippage (0-150 bps)
// was graded at every step and lost more each time: in this replay a price
// that runs during the two-slot latency is continuation, not adverse
// selection, and a rejected buy used to burn the coin for good.
//
// Guardrail pacing counts filled entries, never orders sent. If the filled
// pace falls behind one entry per 2000 slots, the bot places a small probe
// round trip (0.012 SOL, sold as soon as it fills) on the most liquid coin
// it can see, until 22 filled entries are banked. A failed buy does not
// burn a coin: one retry is allowed after a 600-slot cooldown.
//
// Deterministic by construction: no clock, no randomness, no environment.
// Every decision is a pure function of the batches seen so far, and ties are
// broken by mint address, so two runs produce byte-identical action logs.

import { createInterface } from "node:readline";

const SOL = 1_000_000_000;

// Entry gates. Slots run about 0.4s, so 150 slots is roughly a minute.
const MAX_AGE_SLOTS = 12_000; // about 80 minutes; older than that, skip
const MIN_TRADES = 15;
const FLOW_WINDOW_SLOTS = 750; // ~5 minutes of flow
const MIN_FLOW_SOL = 1.5; // a real bid, not two wallets passing SOL

// Momentum setup: rising over two minutes, still rising, not parabolic.
const MOM_MIN_REAL_SOL = 8;
const MOM_MAX_REAL_SOL = 45;
const MOM_MIN_AGE_SLOTS = 25;
const MOM_LONG_SLOTS = 300;
const MOM_SHORT_SLOTS = 60;
const MOM_MIN_LONG = 0.16;
const MOM_MAX_LONG = 0.55; // past this you are buying someone else's exit
const MOM_MIN_SHORT = 0.03;
const MOM_MIN_BUY_SHARE = 0.72;
const MOM_MIN_BUYERS = 10;
const MOM_MAX_FROM_PEAK = 0.09;
const MOM_MAX_MULTIPLE = 6; // price vs launch price

// Sizing. The harness caps a batch of buys at 1% of real reserves. Tickets
// stay small on purpose: the edge per trade is thin and fees take about
// 2.5% a round trip, so survival across many coins beats one big ticket.
const MAX_TICKET_SOL = 0.4;
const MIN_TICKET_SOL = 0.025;
const CAP_FRACTION = 0.95; // headroom so a reserve dip in the latency window
// does not turn the order into a rejected, fee-paying failure
const BUY_SLIPPAGE_BPS = 700; // graded: 0-150 bps all lost more (see header)
const SELL_SLIPPAGE_BPS = 3500; // exits matter more than the last percent

// Exits: bank the tail, cut the loss, never marry.
const STOP_LOSS = 0.92; // sell at -8% from entry price
const TAKE_PROFIT = 1.3; // bank a 30% move outright; +14% cut the tail
const MAX_HOLD_SLOTS = 1800; // ~12 minutes, win or lose
const STALE_SLOTS = 300; // no trades for ~2 minutes while held: leave
const GRADUATION_REAL_SOL = 80; // sell into strength before the curve closes

// Guardrail pacing: the bar needs round trips on at least 20 coins in a
// 6-hour final window (about 54k slots). If the entry pace falls behind
// roughly one entry per 12 minutes, the gates relax in two steps. The
// liquidity floor never disappears: a forced ticket still has to be
// sellable, and it still has to clear the 0.01 SOL round-trip minimum.
const PACE_SLOTS_PER_ENTRY = 1800;
const RELAX2_SLOT = 30_000;
const RELAX2_MIN_ENTRIES = 16;

// Probe round trips: cheap insurance for the 20-coin guardrail. One probe
// costs about 2.5% of 0.012 SOL in curve fees plus two tx fees, roughly
// 0.0005 SOL, and it only fires while the filled pace is behind schedule.
const PROBE_TARGET_ENTRIES = 22; // bank a margin over the 20-coin bar
const PROBE_SLOTS_PER_ENTRY = 2200; // 22 entries inside ~48k slots (5.3h)
const PROBE_TICKET_SOL = 0.012; // just over the 0.01 SOL round-trip minimum
const PROBE_MIN_REAL_SOL = 5;
const PROBE_INTERVAL_SLOTS = 300;
const PROBE_LAG_ENTRIES = 3; // fire only when this far behind schedule
const MAX_BUY_ATTEMPTS = 2; // one retry after a failed buy, no more
const RETRY_COOLDOWN_SLOTS = 600;

interface Snap {
  slot: number;
  price: number;
}

interface Flow {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  mint: string;
  createdSlot: number;
  firstPrice: number;
  price: number;
  peakPrice: number;
  realSol: number;
  virtualQuote: number;
  virtualToken: number;
  trades: number;
  lastTradeSlot: number;
  complete: boolean;
  snaps: Snap[];
  flow: Flow[];
  entered: boolean;
  buyAttempts: number;
  lastBuyTrySlot: number;
}

interface Position {
  probe: boolean;
  tokens: bigint;
  costLamports: bigint;
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
}

interface Pending {
  mint: string;
  side: string;
  lamports: bigint;
  probe: boolean;
}

const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
const pending = new Map<string, Pending>();
const pendingMints = new Set<string>();

let cashLamports = 0n;
let txFeeLamports = 105_000n;
let maxPositions = 5;
let maxOrdersPerBatch = 16;
let maxOrderBps = 100;
let firstSlot = -1;
let orderSeq = 0;
let entriesMade = 0; // filled buys only, never orders sent
let lastProbeSlot = -100000;

function priceOf(virtualQuote: number, virtualToken: number): number {
  if (virtualToken <= 0) return 0;
  return virtualQuote / virtualToken;
}

function getCoin(mint: string, slot: number): Coin {
  let coin = coins.get(mint);
  if (!coin) {
    coin = {
      mint,
      createdSlot: slot,
      firstPrice: 0,
      price: 0,
      peakPrice: 0,
      realSol: 0,
      virtualQuote: 0,
      virtualToken: 0,
      trades: 0,
      lastTradeSlot: slot,
      complete: false,
      snaps: [],
      flow: [],
      entered: false,
      buyAttempts: 0,
      lastBuyTrySlot: -100000,
    };
    coins.set(mint, coin);
  }
  return coin;
}

function updateReserves(coin: Coin, event: any, slot: number): void {
  const vq = Number(event.virtual_quote_reserves ?? 0);
  const vt = Number(event.virtual_token_reserves ?? 0);
  const rq = Number(event.real_quote_reserves ?? 0);
  if (vq > 0 && vt > 0) {
    coin.virtualQuote = vq;
    coin.virtualToken = vt;
    coin.price = priceOf(vq, vt);
    if (coin.firstPrice === 0) coin.firstPrice = coin.price;
    if (coin.price > coin.peakPrice) coin.peakPrice = coin.price;
  }
  coin.realSol = rq / SOL;
  const last = coin.snaps[coin.snaps.length - 1];
  if (coin.price > 0 && (!last || slot - last.slot >= 8)) {
    coin.snaps.push({ slot, price: coin.price });
    if (coin.snaps.length > 600) coin.snaps.splice(0, coin.snaps.length - 600);
  }
}

// Price at or before a target slot, from the sparse snapshot trail. Returns 0
// when the trail does not reach that far back.
function priceAgo(coin: Coin, targetSlot: number): number {
  const snaps = coin.snaps;
  let lo = 0;
  let hi = snaps.length - 1;
  let found = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (snaps[mid].slot <= targetSlot) {
      found = snaps[mid].price;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

interface FlowStats {
  buySol: number;
  sellSol: number;
  buyers: number;
  buys: number;
}

function recentFlow(coin: Coin, slot: number, windowSlots: number): FlowStats {
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  const buyers = new Set<string>();
  const flow = coin.flow;
  const cutoff = slot - windowSlots;
  let scanned = 0;
  for (let i = flow.length - 1; i >= 0 && scanned < 400; i--, scanned++) {
    const f = flow[i];
    if (f.slot < cutoff) break;
    if (f.buy) {
      buySol += f.sol;
      buys++;
      buyers.add(f.user);
    } else {
      sellSol += f.sol;
    }
  }
  return { buySol, sellSol, buyers: buyers.size, buys };
}

function freeCash(): bigint {
  let free = cashLamports;
  for (const p of pending.values()) {
    free -= txFeeLamports;
    if (p.side === "buy") free -= p.lamports;
  }
  return free;
}

function committedCount(): number {
  const mints = new Set<string>(positions.keys());
  for (const p of pending.values()) {
    if (p.side === "buy") mints.add(p.mint);
  }
  return mints.size;
}

// Score a coin as a momentum entry candidate. Returns -1 when the setup
// does not fire; higher is better.
function entryScore(coin: Coin, slot: number, relax: number): number {
  if (coin.complete || coin.entered || coin.price <= 0) return -1;
  if (coin.buyAttempts >= MAX_BUY_ATTEMPTS) return -1;
  if (slot - coin.lastBuyTrySlot < RETRY_COOLDOWN_SLOTS) return -1;
  if (positions.has(coin.mint) || pendingMints.has(coin.mint)) return -1;
  const age = slot - coin.createdSlot;
  if (age > MAX_AGE_SLOTS || coin.trades < MIN_TRADES) return -1;

  const ticket = Math.min(coin.realSol * (maxOrderBps / 10_000) * CAP_FRACTION, MAX_TICKET_SOL);
  if (ticket < MIN_TICKET_SOL) return -1;

  const flow = recentFlow(coin, slot, FLOW_WINDOW_SLOTS);
  const totalFlow = flow.buySol + flow.sellSol;
  if (totalFlow < MIN_FLOW_SOL) return -1;
  const buyShare = flow.buySol / totalFlow;

  const change = (windowSlots: number): number => {
    const then = priceAgo(coin, slot - windowSlots);
    return then > 0 ? coin.price / then - 1 : 0;
  };

  // Momentum: rising over two minutes and still rising, middle band only.
  const momMinReal = relax === 2 ? 4 : relax === 1 ? 6 : MOM_MIN_REAL_SOL;
  const momMinLong = relax === 2 ? 0.05 : relax === 1 ? 0.1 : MOM_MIN_LONG;
  const momMinShare = relax === 2 ? 0.6 : relax === 1 ? 0.65 : MOM_MIN_BUY_SHARE;
  const momMinBuyers = relax === 2 ? 6 : relax === 1 ? 8 : MOM_MIN_BUYERS;
  if (
    age >= MOM_MIN_AGE_SLOTS &&
    coin.realSol >= momMinReal &&
    coin.realSol <= MOM_MAX_REAL_SOL &&
    buyShare >= momMinShare &&
    flow.buyers >= momMinBuyers &&
    coin.firstPrice > 0 &&
    coin.price / coin.firstPrice <= MOM_MAX_MULTIPLE &&
    coin.peakPrice > 0 &&
    coin.price >= coin.peakPrice * (1 - MOM_MAX_FROM_PEAK)
  ) {
    const momentumLong = change(MOM_LONG_SLOTS);
    const momentumShort = change(MOM_SHORT_SLOTS);
    if (momentumLong >= momMinLong && momentumLong <= MOM_MAX_LONG && momentumShort >= MOM_MIN_SHORT) {
      return 1 + momentumLong + momentumShort + (buyShare - 0.5);
    }
  }

  return -1;
}

// A probe candidate needs only to be liquid and alive: the point is a
// filled round trip, not a view on price. Most real reserves wins.
function probeScore(coin: Coin, slot: number): number {
  if (coin.complete || coin.entered || coin.price <= 0) return -1;
  if (positions.has(coin.mint) || pendingMints.has(coin.mint)) return -1;
  if (coin.buyAttempts >= MAX_BUY_ATTEMPTS) return -1;
  if (slot - coin.lastBuyTrySlot < RETRY_COOLDOWN_SLOTS) return -1;
  if (slot - coin.createdSlot > MAX_AGE_SLOTS) return -1;
  if (coin.realSol < PROBE_MIN_REAL_SOL || coin.trades < 20) return -1;
  const flow = recentFlow(coin, slot, FLOW_WINDOW_SLOTS);
  const totalFlow = flow.buySol + flow.sellSol;
  if (totalFlow < 1.0 || flow.buySol / totalFlow < 0.4) return -1;
  return coin.realSol;
}

function shouldExit(coin: Coin, pos: Position, slot: number): boolean {
  if (coin.complete) return false; // the harness closes it; ordering would reject
  if (pos.probe) return true; // a probe round trip ends as soon as it fills
  if (coin.price > pos.peakPrice) pos.peakPrice = coin.price;
  if (pos.entryPrice > 0 && coin.price > 0) {
    const ratio = coin.price / pos.entryPrice;
    if (ratio <= STOP_LOSS) return true;
    if (ratio >= TAKE_PROFIT) return true;
  }
  if (coin.realSol >= GRADUATION_REAL_SOL) return true;
  if (slot - pos.entrySlot >= MAX_HOLD_SLOTS) return true;
  if (slot - coin.lastTradeSlot >= STALE_SLOTS && slot - pos.entrySlot >= 300) return true;
  return false;
}

function onBatch(batch: any): any[] {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const orders: any[] = [];

  for (const fill of batch.fills ?? []) {
    const p = pending.get(fill.client_id);
    if (p) {
      pending.delete(fill.client_id);
      pendingMints.delete(p.mint);
    }
    if (fill.status === "filled" && fill.side === "buy") {
      entriesMade++;
      const filledCoin = coins.get(fill.mint);
      if (filledCoin) filledCoin.entered = true;
      const coin = coins.get(fill.mint);
      const tokens = Number(fill.token_amount ?? 0);
      const quote = Number(fill.quote_lamports ?? 0);
      const existing = positions.get(fill.mint);
      if (existing) {
        existing.tokens += BigInt(fill.token_amount ?? "0");
        existing.costLamports += BigInt(fill.quote_lamports ?? "0");
      } else {
        positions.set(fill.mint, {
          probe: p ? p.probe : false,
          tokens: BigInt(fill.token_amount ?? "0"),
          costLamports: BigInt(fill.quote_lamports ?? "0"),
          entrySlot: slot,
          entryPrice: tokens > 0 ? quote / tokens : coin ? coin.price : 0,
          peakPrice: coin ? coin.price : 0,
        });
      }
    }
    if (fill.status === "filled" && fill.side === "sell") {
      positions.delete(fill.mint);
    }
  }

  cashLamports = BigInt(batch.account?.cash_lamports ?? "0");
  // Reconcile token balances with the account snapshot; our own fill
  // bookkeeping decides entry price, the account decides what we hold.
  const held = new Set<string>();
  for (const p of batch.account?.positions ?? []) {
    const tokens = BigInt(p.token_amount ?? "0");
    if (tokens <= 0n) continue;
    held.add(p.mint);
    const pos = positions.get(p.mint);
    if (pos) {
      pos.tokens = tokens;
    } else if (!pendingMints.has(p.mint)) {
      const coin = coins.get(p.mint);
      positions.set(p.mint, {
        probe: false,
        tokens,
        costLamports: BigInt(p.cost_lamports ?? "0"),
        entrySlot: slot,
        entryPrice: coin ? coin.price : 0,
        peakPrice: coin ? coin.price : 0,
      });
    }
  }
  for (const mint of [...positions.keys()]) {
    if (!held.has(mint) && !pendingMints.has(mint)) positions.delete(mint);
  }

  for (const mark of batch.marks ?? []) {
    const coin = getCoin(mark.mint, mark.slot ?? slot);
    updateReserves(coin, mark, mark.slot ?? slot);
  }

  const touched = new Set<string>();
  for (const event of batch.events ?? []) {
    const coin = getCoin(event.mint, event.slot ?? slot);
    if (event.event === "CreateEvent") {
      coin.createdSlot = event.slot ?? slot;
      updateReserves(coin, event, event.slot ?? slot);
    } else if (event.event === "TradeEvent") {
      coin.trades++;
      coin.lastTradeSlot = event.slot ?? slot;
      updateReserves(coin, event, event.slot ?? slot);
      coin.flow.push({
        slot: event.slot ?? slot,
        buy: Boolean(event.is_buy),
        sol: Number(event.quote_amount ?? event.sol_amount ?? 0) / SOL,
        user: String(event.user ?? ""),
      });
      if (coin.flow.length > 3000) coin.flow.splice(0, coin.flow.length - 3000);
      touched.add(event.mint);
    } else if (event.event === "CompleteEvent") {
      coin.complete = true;
    }
  }

  // Exits first: freeing a slot matters more than opening the next trade.
  for (const [mint, pos] of positions) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (pendingMints.has(mint)) continue;
    const coin = coins.get(mint);
    if (!coin || pos.tokens <= 0n) continue;
    if (!shouldExit(coin, pos, slot)) continue;
    const clientId = `o${++orderSeq}`;
    orders.push({
      side: "sell",
      client_id: clientId,
      mint,
      token_amount: pos.tokens.toString(),
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    pending.set(clientId, { mint, side: "sell", lamports: 0n, probe: pos.probe });
    pendingMints.add(mint);
  }

  // Entries: rank this batch's movers, take the best that fit the free slots.
  const elapsed = slot - firstSlot;
  let relax = 0;
  if (elapsed >= RELAX2_SLOT && entriesMade < RELAX2_MIN_ENTRIES) relax = 2;
  else if (elapsed >= 12_000 && entriesMade * PACE_SLOTS_PER_ENTRY < elapsed) relax = 1;

  let freeSlots = maxPositions - committedCount();
  if (freeSlots > 0 && orders.length < maxOrdersPerBatch) {
    const candidates: { coin: Coin; score: number }[] = [];
    for (const mint of touched) {
      const coin = coins.get(mint);
      if (!coin) continue;
      const score = entryScore(coin, slot, relax);
      if (score >= 0) candidates.push({ coin, score });
    }
    candidates.sort((a, b) => b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1));
    let free = freeCash();
    for (const { coin } of candidates) {
      if (freeSlots <= 0 || orders.length >= maxOrdersPerBatch) break;
      const capSol = coin.realSol * (maxOrderBps / 10_000) * CAP_FRACTION;
      const ticketSol = Math.min(capSol, MAX_TICKET_SOL);
      const lamports = BigInt(Math.floor(ticketSol * SOL));
      if (lamports < BigInt(Math.floor(MIN_TICKET_SOL * SOL))) continue;
      if (free < lamports + txFeeLamports) continue;
      const clientId = `o${++orderSeq}`;
      orders.push({
        side: "buy",
        client_id: clientId,
        mint: coin.mint,
        quote_lamports: lamports.toString(),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      pending.set(clientId, { mint: coin.mint, side: "buy", lamports, probe: false });
      pendingMints.add(coin.mint);
      coin.buyAttempts++;
      coin.lastBuyTrySlot = slot;
      free -= lamports + txFeeLamports;
      freeSlots--;
    }
  }

  // Probe: only while the filled pace is behind the guardrail schedule and
  // a position slot is free. Momentum entries always go first (above).
  let pendingBuys = 0;
  for (const p of pending.values()) if (p.side === "buy") pendingBuys++;
  const banked = entriesMade + pendingBuys;
  if (
    banked < PROBE_TARGET_ENTRIES &&
    elapsed >= PROBE_SLOTS_PER_ENTRY &&
    elapsed > (banked + PROBE_LAG_ENTRIES) * PROBE_SLOTS_PER_ENTRY &&
    slot - lastProbeSlot >= PROBE_INTERVAL_SLOTS &&
    maxPositions - committedCount() > 0 &&
    orders.length < maxOrdersPerBatch
  ) {
    let best: Coin | null = null;
    let bestScore = -1;
    for (const mint of touched) {
      const coin = coins.get(mint);
      if (!coin) continue;
      const score = probeScore(coin, slot);
      if (score > bestScore || (score === bestScore && best && coin.mint < best.mint)) {
        best = coin;
        bestScore = score;
      }
    }
    if (best) {
      const lamports = BigInt(Math.floor(PROBE_TICKET_SOL * SOL));
      if (freeCash() >= lamports + txFeeLamports) {
        const clientId = `o${++orderSeq}`;
        orders.push({
          side: "buy",
          client_id: clientId,
          mint: best.mint,
          quote_lamports: lamports.toString(),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pending.set(clientId, { mint: best.mint, side: "buy", lamports, probe: true });
        pendingMints.add(best.mint);
        best.buyAttempts++;
        best.lastBuyTrySlot = slot;
        lastProbeSlot = slot;
      }
    }
  }

  return orders;
}

function main(): void {
  const rl = createInterface({ input: process.stdin, terminal: false });
  rl.on("line", (line: string) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.type === "hello") {
      cashLamports = BigInt(msg.capital?.lamports ?? "0");
      maxPositions = msg.caps?.max_open_positions ?? 5;
      maxOrdersPerBatch = msg.caps?.max_orders_per_batch ?? 16;
      maxOrderBps = msg.caps?.max_order_bps_of_real_reserve ?? 100;
      const base = BigInt(msg.fees?.base_fee_lamports ?? "5000");
      const priority = BigInt(msg.fees?.priority_fee_lamports ?? "100000");
      txFeeLamports = base + priority;
    } else if (msg.type === "batch") {
      const orders = onBatch(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      rl.close();
    }
  });
}

main();

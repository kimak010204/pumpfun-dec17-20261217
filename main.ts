// Selective launch sniper for the pumpfun-replay/v2 hello/batch/orders protocol.
// Idea: a brand-new curve is only interesting in its first few slots, and only
// when exactly two distinct non-creator buyers have already shown up with no
// sells yet. That tiny, specific crowd is the quality signal; spraying every
// launch just bleeds the ~1.25% curve fee plus a tx fee on each round trip.
// A small pace-limited filler tier keeps breadth up so the 20-coin guardrail
// is met inside a 6-hour window even if quality launches are scarce.
// Exits are mechanical and slot-based: take profit, stop loss, creator sell,
// a short maximum hold, or a long quiet stretch. Everything is a pure
// function of the batches seen so far: no clock, no randomness, no network.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- strategy parameters (swept on the dev window; see repo history) ----
const P = {
  decideWindowSlots: 6, // only judge a launch this many slots after creation
  tierACreatorMaxSol: 0.3, // creator's own buy must be modest
  tierAReserveMinSol: 3,
  tierAReserveMaxSol: 30,
  tierAStakeSol: 0.2, // harness cap (1% of real reserve) binds below 20 SOL reserve
  fillerCreatorMaxSol: 1.0,
  fillerReserveMinSol: 1.0,
  fillerStrictReserveSol: 2.0, // preferred filler: deeper curve first
  fillerLooseDeficit: 3, // only relax filler quality when this far behind pace
  fillerStakeSol: 0.011, // just above the 0.01 SOL round-trip guardrail
  fillerBaseGoal: 10, // breadth goal at window start ...
  fillerGoalPerSlots: 4200, // ... growing by one coin per this many slots
  takeProfitRatio: 1.25, // sell when estimated net proceeds reach +25% of cost
  stopLossRatio: 0.92, // sell when estimated net proceeds fall to -8% of cost
  maxHoldSlots: 4,
  quietSlots: 200,
  buySlippageBps: 1000,
  sellSlippageBps: 3000,
};

interface Launch {
  mint: string;
  createdSlot: number;
  creator: string;
  creatorBuySol: number;
  buyers: Map<string, number>; // non-creator buyer -> SOL bought
  firstBuyerSlot: number;
  secondBuyerSlot: number;
  sells: number;
  lastTradeSlot: number;
  reserveSol: number;
  creatorSold: boolean;
  sellPressure: boolean; // a non-creator sold after we entered
}

interface Held {
  entrySlot: number; // slot the position was first seen in the account
  lastTradeSlot: number;
  creator: string;
}

const launches = new Map<string, Launch>();
const held = new Map<string, Held>();
const boughtMints = new Set<string>();
const exitSent = new Set<string>();
let firstSlot = -1;
let buysDecided = 0;

function solOf(lamports: string): number {
  return Number(BigInt(lamports)) / SOL;
}

// Estimated net SOL from selling `tokens` into the curve right now:
// constant-product on virtual reserves, minus curve fees (~1.25%) and tx fee.
function estimatedNetProceeds(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves <= 0n) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves) / SOL;
  const t = Number(tokens);
  if (!(vt > 0) || !(vq > 0) || !(t > 0)) return 0;
  const gross = vq - (vq * vt) / (vt + t);
  const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
  const txFee = Number(state.txFeeLamports()) / SOL;
  return gross * (1 - feeBps / 10000) - txFee;
}

function trackEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      launches.set(e.mint, {
        mint: e.mint,
        createdSlot: e.slot,
        creator: e.creator,
        creatorBuySol: 0,
        buyers: new Map(),
        firstBuyerSlot: -1,
        secondBuyerSlot: -1,
        sells: 0,
        lastTradeSlot: e.slot,
        reserveSol: 0,
        creatorSold: false,
        sellPressure: false,
      });
    } else if (e.event === 'TradeEvent') {
      const l = launches.get(e.mint);
      const h = held.get(e.mint);
      if (h) h.lastTradeSlot = e.slot;
      if (!l) continue;
      l.lastTradeSlot = e.slot;
      l.reserveSol = solOf(e.real_quote_reserves);
      const amount = solOf(e.quote_amount);
      if (e.is_buy) {
        if (e.user === l.creator) {
          l.creatorBuySol += amount;
        } else {
          if (!l.buyers.has(e.user)) {
            if (l.buyers.size === 0) l.firstBuyerSlot = e.slot;
            if (l.buyers.size === 1) l.secondBuyerSlot = e.slot;
          }
          l.buyers.set(e.user, (l.buyers.get(e.user) ?? 0) + amount);
        }
      } else {
        l.sells += 1;
        if (e.user === l.creator) l.creatorSold = true;
        else l.sellPressure = true;
      }
    }
  }
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  trackEvents(batch);

  // Sync held positions with the account the harness reports each batch.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) {
      held.delete(mint);
      exitSent.delete(mint);
    }
  }
  for (const mint of state.positions.keys()) {
    if (!held.has(mint)) {
      const l = launches.get(mint);
      held.set(mint, {
        entrySlot: batch.slot,
        lastTradeSlot: l ? l.lastTradeSlot : batch.slot,
        creator: l ? l.creator : '',
      });
    }
  }

  const orders: OrderInput[] = [];
  const pendingSell = new Set<string>();
  const pendingBuy = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    else pendingBuy.add(p.order.mint);
  }

  // ---- exits first: freeing a slot matters more than a new entry ----
  for (const [mint, pos] of state.positions) {
    if (pendingSell.has(mint) || exitSent.has(mint)) continue;
    const h = held.get(mint);
    const l = launches.get(mint);
    const cost = Number(pos.cost_lamports) / SOL;
    const net = estimatedNetProceeds(state, mint, pos.token_amount);
    const ratio = cost > 0 ? net / cost : 0;
    const holdSlots = h ? batch.slot - h.entrySlot : 0;
    const quietFor = h ? batch.slot - h.lastTradeSlot : 0;
    const shouldExit =
      ratio >= P.takeProfitRatio ||
      ratio <= P.stopLossRatio ||
      (l !== undefined && l.creatorSold) ||
      (l !== undefined && l.sellPressure) ||
      holdSlots >= P.maxHoldSlots ||
      quietFor >= P.quietSlots;
    if (shouldExit) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: P.sellSlippageBps,
      });
      exitSent.add(mint);
    }
  }

  // ---- entries ----
  const maxOpen = state.hello.caps.max_open_positions;
  let committed = state.committedPositionCount();
  const elapsed = batch.slot - firstSlot;
  const breadthGoal = P.fillerBaseGoal + Math.floor(elapsed / P.fillerGoalPerSlots);

  const candidates: Launch[] = [];
  for (const l of launches.values()) {
    const age = batch.slot - l.createdSlot;
    if (age > P.decideWindowSlots) continue;
    if (boughtMints.has(l.mint) || pendingBuy.has(l.mint)) continue;
    if (l.sells > 0 || l.creatorSold) continue;
    candidates.push(l);
  }
  // Deterministic order: larger reserve first, mint as tie-break.
  candidates.sort((a, b) => b.reserveSol - a.reserveSol || (a.mint < b.mint ? -1 : 1));

  const tryBuy = (l: Launch, stakeSol: number): boolean => {
    if (committed >= maxOpen) return false;
    if (orders.length >= state.hello.caps.max_orders_per_batch) return false;
    const cap = Number(state.maxBuyLamports(l.mint)) / SOL;
    const stake = Math.min(stakeSol, cap);
    if (stake < 0.01) return false; // below guardrail size: not worth the fees
    if (stake + Number(state.txFeeLamports()) / SOL > Number(state.freeCashLamports()) / SOL) return false;
    orders.push({
      side: 'buy',
      mint: l.mint,
      quote_lamports: BigInt(Math.floor(stake * SOL)),
      max_slippage_bps: P.buySlippageBps,
    });
    boughtMints.add(l.mint);
    buysDecided += 1;
    committed += 1;
    return true;
  };

  // Tier A: exactly two distinct non-creator buyers, modest creator buy.
  for (const l of candidates) {
    if (l.buyers.size !== 2) continue;
    if (l.creatorBuySol > P.tierACreatorMaxSol) continue;
    if (l.reserveSol < P.tierAReserveMinSol || l.reserveSol > P.tierAReserveMaxSol) continue;
    tryBuy(l, P.tierAStakeSol);
  }

  // Tier B: pace-limited filler for breadth, only while behind the goal.
  // Strict filler (deeper curves) is taken whenever available; the loose
  // tier only opens when we are several coins behind the pace goal, so a
  // quiet stretch cannot sink the 20-coin guardrail but loose filler does
  // not crowd out better launches while we are on pace.
  if (buysDecided < breadthGoal) {
    const fillerPass = (reserveMinSol: number): void => {
      for (const l of candidates) {
        if (buysDecided >= breadthGoal) break;
        if (boughtMints.has(l.mint)) continue;
        if (l.buyers.size < 1 || l.buyers.size > 2) continue;
        if (l.creatorBuySol > P.fillerCreatorMaxSol) continue;
        if (l.reserveSol < reserveMinSol) continue;
        tryBuy(l, P.fillerStakeSol);
      }
    };
    fillerPass(P.fillerStrictReserveSol);
    if (breadthGoal - buysDecided >= P.fillerLooseDeficit) {
      fillerPass(P.fillerReserveMinSol);
    }
  }

  // Forget stale launches we neither hold nor will judge again.
  if (launches.size > 4000) {
    for (const [mint, l] of launches) {
      if (batch.slot - l.createdSlot > 1000 && !held.has(mint)) launches.delete(mint);
    }
  }

  return orders;
}

await runBot({ onBatch });

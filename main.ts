// Deterministic pump.fun paper-trading bot for the agent-fun/replay/v2 harness.
//
// Idea, in one paragraph: most new bonding curves bleed out, and round-trip fees
// (about 1.25% each way plus a fixed transaction fee) mean a trade needs a real
// move just to break even. Dev-window replay showed momentum entries buy local
// tops, so this bot instead buys quiet accumulation: a mature coin (30+ minutes
// old, 8-40 SOL of real reserve) sitting 5-35% below its peak with a roughly
// flat price over the last two minutes while recent flow is dominated by
// distinct buyers. It sizes at the harness cap (1% of the coin's real reserve) up to a
// per-trade ceiling, then exits on take-profit, stop-loss, a trailing give-back
// rule, flow reversal, or a time stop. A pacing rule watches how many distinct
// coins have completed a round trip versus the clock and progressively loosens
// the entry bar (with smaller stakes) so the 20-coin guardrail is met even in a
// quiet final window. No clock, environment, or randomness is read: every
// decision is a pure function of the batches the harness sends (hello, batch
// events, marks, fills, account), so two runs emit identical orders.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- strategy parameters (tuned on the kit dev window, see candidates.md) ----
// Chosen on the dev window (candidates.md): quiet accumulation in mature coins
// beat every momentum variant, which systematically bought local tops.
const P = {
  minRealSol: 8, // coin must already hold this much real SOL
  lookbackSec: 120, // momentum measurement window
  momMin: -0.05, // price roughly flat over the lookback: no chasing, no freefall
  momMax: 0.06,
  flowSec: 180, // flow measurement window
  flowMin: 0.7, // buy share of recent SOL volume
  volMinSol: 0.5, // recent volume floor, SOL
  buyersMin: 3, // distinct buyers in the flow window
  stakeMaxSol: 0.6, // per-trade ceiling (the 1%-of-reserve cap usually binds)
  stakeMinSol: 0.02, // never bother below this (fees eat it)
  takeProfit: 0.12, // sell everything at this net gain
  stopLoss: 0.08, // sell everything at this net loss
  trailArm: 0.12, // trailing rule arms once net gain reaches this
  trailGiveBack: 0.55, // sell if gain falls below this fraction of the peak gain
  maxHoldSec: 900, // time stop
  maxEntriesPerMint: 2,
  reentryCooldownSec: 600,
  buySlippageBps: 300,
  sellSlippageBps: 1200,
  ageMinSec: 1800, // coin must be at least this old
  realMaxSol: 40, // skip coins already near completion
  ddMin: -0.35, // price vs its peak: buy only inside this drawdown band
  ddMax: -0.05,
};

const LAMPORTS = 1e9;
const FEE_RATE = 0.0125; // protocol 95bps + creator 30bps, both sides

interface TradeTick {
  ts: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number; // virtual quote / virtual token, scaled
}

interface MintState {
  ticks: TradeTick[];
  firstSeenTs: number;
  peakPrice: number;
  entries: number;
  lastExitTs: number;
  lastAttemptTs: number;
  attempts: number;
}

interface HeldState {
  entryTs: number;
  peakGain: number;
  sellPending: boolean;
}

const mints = new Map<string, MintState>();
const held = new Map<string, HeldState>();
const roundTripped = new Set<string>();
let startTs = -1;
let nowTs = -1;

function mintState(mint: string): MintState {
  let m = mints.get(mint);
  if (m === undefined) {
    m = { ticks: [], firstSeenTs: -1, peakPrice: 0, entries: 0, lastExitTs: -1e18, lastAttemptTs: -1e18, attempts: 0 };
    mints.set(mint, m);
  }
  return m;
}

/** Price at or before `ts` from the tick history, or null if history is short. */
function priceAt(m: MintState, ts: number): number | null {
  const t = m.ticks;
  if (t.length === 0 || t[0].ts > ts) return null;
  let lo = 0;
  let hi = t.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (t[mid].ts <= ts) lo = mid;
    else hi = mid - 1;
  }
  return t[lo].price;
}

interface Flow {
  buySol: number;
  sellSol: number;
  buyers: number;
}

function recentFlow(m: MintState, sinceTs: number): Flow {
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (let i = m.ticks.length - 1; i >= 0; i--) {
    const t = m.ticks[i];
    if (t.ts < sinceTs) break;
    if (t.buy) {
      buySol += t.sol;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
    }
  }
  return { buySol, sellSol, buyers: buyers.size };
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Fold this batch's trades into per-mint history; advance the event clock.
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (Number.isFinite(ts) && ts > 0) {
        if (startTs < 0) startTs = ts;
        if (ts > nowTs) nowTs = ts;
      }
      if (e.event === 'CreateEvent') {
        const cm = mintState(e.mint);
        if (cm.firstSeenTs < 0) cm.firstSeenTs = ts;
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const m = mintState(e.mint);
      if (m.firstSeenTs < 0) m.firstSeenTs = ts;
      const vq = Number(e.virtual_quote_reserves);
      const vt = Number(e.virtual_token_reserves);
      if (vq > 0 && vt > 0) {
        m.ticks.push({
          ts,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS,
          user: e.user,
          price: vq / vt,
        });
        if (vq / vt > m.peakPrice) m.peakPrice = vq / vt;
        // Keep roughly the last 20 minutes; older ticks only slow the scan.
        while (m.ticks.length > 2 && m.ticks[0].ts < nowTs - 1200) m.ticks.shift();
      }
      touched.add(e.mint);
    }
    if (nowTs < 0) return orders;

    // Track fills: a filled sell completes a round trip and starts the cooldown.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'sell' && !f.client_id.startsWith('_')) {
        roundTripped.add(f.mint);
        mintState(f.mint).lastExitTs = nowTs;
        held.delete(f.mint);
      }
      if (f.side === 'buy') {
        mintState(f.mint).entries += 1;
        if (!held.has(f.mint)) held.set(f.mint, { entryTs: nowTs, peakGain: 0, sellPending: false });
      }
    }
    // Positions the harness closed itself (curve complete) leave `held`.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    const txFee = Number(state.txFeeLamports()) / LAMPORTS;

    // ---- exits first: free the position slots before considering entries ----
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      let h = held.get(mint);
      if (h === undefined) {
        h = { entryTs: nowTs, peakGain: 0, sellPending: false };
        held.set(mint, h);
      }
      const sellPending = [...state.pending.values()].some(
        (p) => p.order.side === 'sell' && p.order.mint === mint,
      );
      if (sellPending) continue;
      // Estimated net proceeds of selling everything into the curve right now:
      // constant-product output, less curve fees and the transaction fee.
      const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
      const vt = Number(curve.virtual_token_reserves);
      const tokens = Number(pos.token_amount);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (vq <= 0 || vt <= 0 || tokens <= 0 || cost <= 0) continue;
      const proceeds = (vq * tokens) / (vt + tokens);
      const net = proceeds * (1 - FEE_RATE) - txFee;
      const gain = net / cost - 1;
      if (gain > h.peakGain) h.peakGain = gain;

      const m = mintState(mint);
      const flow = recentFlow(m, nowTs - 120);
      const flowTotal = flow.buySol + flow.sellSol;
      const sellDominant = flowTotal > 0.3 && flow.sellSol / flowTotal > 0.72;

      const shouldSell =
        gain >= P.takeProfit ||
        gain <= -P.stopLoss ||
        (h.peakGain >= P.trailArm && gain <= h.peakGain * P.trailGiveBack) ||
        nowTs - h.entryTs >= P.maxHoldSec ||
        (sellDominant && gain < 0.02 && nowTs - h.entryTs >= 120);
      if (shouldSell && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: P.sellSlippageBps,
        });
        h.sellPending = true;
      }
    }

    // ---- entries ----
    // Pacing: aim for ~26 distinct round-tripped coins per 6 hours. If behind
    // pace, loosen the bar in two steps and shrink the stake.
    const elapsed = Math.max(0, nowTs - startTs);
    // The scored window is 6 hours: pace toward 24 distinct coins by then, and
    // never loosen once that many are done, however long the replay runs.
    const expected = Math.min(24, (24 * elapsed) / 21600);
    const done = roundTripped.size + state.positions.size;
    const behind = expected - done;
    const loosen = done >= 24 ? 0 : behind > 9 ? 2 : behind > 5 ? 1 : 0;

    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    // A sell decided this batch frees its slot only after it fills, so do not
    // count it here; the harness cap counts held plus pending buys.
    let freeCash = Number(state.freeCashLamports()) / LAMPORTS;

    // Rank candidates by momentum quality so the best signals get the slots.
    interface Cand {
      mint: string;
      score: number;
      stakeSol: number;
    }
    const cands: Cand[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const m = mintState(mint);
      if (m.entries >= P.maxEntriesPerMint) continue;
      if (nowTs - m.lastExitTs < P.reentryCooldownSec) continue;
      if (nowTs - m.lastAttemptTs < 45) continue; // rejected/failed buy: brief pause
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const minReal = loosen === 2 ? 1.2 : loosen === 1 ? 1.8 : P.minRealSol;
      if (realSol < minReal || (loosen === 0 && realSol > P.realMaxSol)) continue;
      if (loosen === 0 && m.firstSeenTs >= 0 && nowTs - m.firstSeenTs < P.ageMinSec) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const stakeCap = loosen === 2 ? 0.015 : loosen === 1 ? 0.03 : P.stakeMaxSol;
      const stake = Math.min(capSol * 0.98, stakeCap);
      if (stake < (loosen > 0 ? 0.011 : P.stakeMinSol)) continue;

      const last = m.ticks[m.ticks.length - 1];
      if (last === undefined) continue;
      const past = priceAt(m, nowTs - P.lookbackSec);
      if (past === null || past <= 0) continue;
      const mom = last.price / past - 1;
      const momMin = loosen === 2 ? -0.02 : loosen === 1 ? 0.0 : P.momMin;
      if (mom < momMin || mom > (loosen === 2 ? 0.25 : P.momMax)) continue;

      const flow = recentFlow(m, nowTs - P.flowSec);
      const vol = flow.buySol + flow.sellSol;
      const flowMin = loosen === 2 ? 0.52 : loosen === 1 ? 0.57 : P.flowMin;
      const volMin = loosen === 2 ? 0.25 : loosen === 1 ? 0.45 : P.volMinSol;
      const buyersMin = loosen === 2 ? 3 : loosen === 1 ? 4 : P.buyersMin;
      if (vol < volMin || flow.buyers < buyersMin) continue;
      if (vol <= 0 || flow.buySol / vol < flowMin) continue;

      if (loosen === 0 && m.peakPrice > 0) {
        const dd = last.price / m.peakPrice - 1;
        if (dd < P.ddMin || dd > P.ddMax) continue;
      }
      const score = flow.buySol / vol - Math.abs(mom) + Math.min(realSol, 30) / 100;
      cands.push({ mint, score, stakeSol: stake });
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    for (const c of cands) {
      if (slots <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (freeCash < c.stakeSol + txFee) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: BigInt(Math.floor(c.stakeSol * LAMPORTS)),
        max_slippage_bps: P.buySlippageBps,
      });
      mintState(c.mint).lastAttemptTs = nowTs;
      mintState(c.mint).attempts += 1;
      freeCash -= c.stakeSol + txFee;
      slots -= 1;
    }

    return orders;
  },
});

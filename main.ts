// Pump.fun 6h free paper replay bot (Dec 13 window).
// Lesson from the dev window: chasing big momentum lost heavily;
// tiny positions with fast, mechanical exits lost the least.
// So: 0.025 SOL clips, a buy-ratio gate before any entry, hard
// take-profit / stop-loss / trailing exits, deterministic order.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const CFG = {
  clipSol: 0.025,          // one rug cannot sink the run
  minReserveSol: 4,        // skip dust pools
  momentum: 0.025,         // 12-print price lift required
  minBuys: 4,
  buyRatio: 1.25,          // buyers must outspend sellers
  takeProfit: 0.16,
  stopLoss: 0.07,
  trail: 0.1,
  maxHoldSlots: 220,
  maxPositions: 5,         // spread risk, never concentrate
};

interface Track {
  prints: number[]; buys: number; buySol: number; sellSol: number;
  lastSlot: number; reserveSol: number;
}
interface Position { entry: number; peak: number; since: number }

const tracks = new Map<string, Track>();
const positions = new Map<string, Position>();
const traded = new Set<string>();
let firstSlot = -1;

function markPrice(vq: string, vt: string): number {
  const quote = Number(BigInt(vq)) / 1e9;
  const tokens = Number(BigInt(vt));
  return tokens > 0 ? quote / tokens : 0;
}

const bot = {
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    const orders: OrderInput[] = [];
    const marks = new Map(batch.marks.map((m) => [m.mint, m]));

    for (const ev of batch.events) {
      if (ev.event !== 'TradeEvent') continue;
      let t = tracks.get(ev.mint);
      if (!t) {
        t = { prints: [], buys: 0, buySol: 0, sellSol: 0,
          lastSlot: batch.slot, reserveSol: 0 };
        tracks.set(ev.mint, t);
      }
      const price = markPrice(ev.virtual_quote_reserves,
        ev.virtual_token_reserves);
      if (price > 0) {
        t.prints.push(price);
        if (t.prints.length > 40) t.prints.shift();
      }
      const sol = Number(BigInt(ev.quote_amount)) / 1e9;
      if (ev.is_buy) { t.buys++; t.buySol += sol; }
      else { t.sellSol += sol; }
      t.lastSlot = batch.slot;
      t.reserveSol = Number(BigInt(ev.real_quote_reserves)) / 1e9;
    }

    // Exits before entries: free the slot, bank the result.
    for (const pos of state.account.positions) {
      const held = positions.get(pos.mint);
      const mark = marks.get(pos.mint);
      if (!held || !mark) continue;
      const price = markPrice(mark.virtual_quote_reserves,
        mark.virtual_token_reserves);
      if (price <= 0) continue;
      held.peak = Math.max(held.peak, price);
      const ret = price / held.entry - 1;
      const aged = batch.slot - held.since > CFG.maxHoldSlots;
      const trailing = ret > 0.15 && price < held.peak * (1 - CFG.trail);
      if (ret >= CFG.takeProfit || ret <= -CFG.stopLoss || aged || trailing) {
        orders.push({ side: 'sell', mint: pos.mint,
          token_amount: pos.token_amount, max_slippage_bps: 1500 });
        positions.delete(pos.mint);
      }
    }

    const openCount = state.account.positions.length -
      orders.filter((o) => o.side === 'sell').length;
    const cashSol = Number(BigInt(state.account.cash_lamports)) / 1e9;
    // Late in the window, if we barely traded, loosen slightly so
    // idle cash still gets a chance to work.
    const explore = batch.slot - firstSlot > 18000 && traded.size < 24;

    interface Candidate { mint: string; score: number; price: number; reserveSol: number }
    const candidates: Candidate[] = [];
    for (const [mint, t] of tracks) {
      if (positions.has(mint) || t.prints.length < 6) continue;
      if (batch.slot - t.lastSlot > 120) continue;
      if (t.reserveSol < CFG.minReserveSol) continue;
      const now = t.prints[t.prints.length - 1];
      const then = t.prints[Math.max(0, t.prints.length - 12)];
      const momentum = then > 0 ? now / then - 1 : 0;
      const ratio = t.buySol / Math.max(0.001, t.sellSol);
      const strong = momentum >= CFG.momentum && t.buys >= CFG.minBuys &&
        ratio >= CFG.buyRatio;
      const exploratory = explore && t.buys >= 8 && ratio >= 1.2 &&
        momentum > -0.05;
      if (strong || exploratory) {
        candidates.push({ mint, price: now, reserveSol: t.reserveSol,
          score: momentum * Math.min(3, ratio) });
      }
    }
    // Deterministic: strongest first, mint as tie-break.
    candidates.sort((a, b) => b.score - a.score ||
      (a.mint < b.mint ? -1 : 1));

    let slots = Math.max(0, CFG.maxPositions - openCount);
    for (const c of candidates) {
      if (slots <= 0 || orders.length >= 12) break;
      // Cap at 0.8% of the real reserve: the harness rejects buys
      // above 1% of it, and a rejected order still costs replay time.
      const spend = Math.min(CFG.clipSol, cashSol * 0.08,
        c.reserveSol * 0.008);
      if (spend < 0.015) continue;
      orders.push({ side: 'buy', mint: c.mint,
        quote_lamports: BigInt(Math.floor(spend * 1e9)).toString(),
        max_slippage_bps: 1200 });
      positions.set(c.mint,
        { entry: c.price, peak: c.price, since: batch.slot });
      traded.add(c.mint);
      slots--;
    }
    return orders;
  },
};
await runBot(bot);

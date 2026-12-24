/**
 * Shadow-execution report: what happened to every order the paper exchange accepted, including the ones that
 * did not fill. Reads a finished ledger only; it changes no fill, no accounting and no decision.
 */
import { bpsOf, fmtMoney, fmtQty, minBig, notional, parsePrice, parseQty, type Decimal } from '../core/money.js';
import type { Side } from '../core/side.js';
import type { LedgerEntry } from '../ledger/types.js';

export type ShadowOutcome = 'filled' | 'partial' | 'missed' | 'open_at_end' | 'rejected_by_venue' | 'never_live';

/** Why quantity went unfilled, most informative evidence first. */
export type MissReason =
  /** An eligible print was discarded as stale: the data cannot say whether we filled. */
  | 'undecidable_stale_print'
  /** Prints traded at our price but the assumed queue ahead absorbed them. */
  | 'queue_not_cleared'
  /** An eligible print was used up before reaching us, by the queue and/or our own earlier orders; the ledger does not say which. */
  | 'exhausted_ahead'
  /** We filled in part, then ran out of eligible prints. `missedQty` is what the queue cost us of the rest. */
  | 'insufficient_volume'
  /**
   * The only prints at our price came while the order was in play but not live: after it was sent and up to the
   * instant it went live, or after its cancel took effect and before the cancel was final. Latency cost us those.
   */
  | 'outside_live_interval'
  /** No print reached our price while the order was in play. Prints before it was sent or after it was final do not count. */
  | 'price_not_traded';

/** Why the data cannot settle what happened to an order. The replay still made an assumption; this marks it. */
export type Unknowable =
  /** An eligible print was discarded as too stale to place in venue order. */
  | 'stale_print'
  /** A print shares the activation millisecond: which came first is unknown, and no fill was assumed. */
  | 'activation_tie'
  /** A print in the millisecond the cancel took effect. The replay lets the print win. */
  | 'cancel_tie'
  /** An eligible print carried no aggressor side; it was assumed able to hit us. */
  | 'aggressor_unknown'
  /** The recording ended before late prints could be ruled out for a cancelled order. */
  | 'cancel_not_final';

export interface ShadowOrder {
  orderId: string;
  side: Side;
  price: Decimal;
  qty: Decimal;
  filledQty: Decimal;
  /**
   * Hypothetical for this order alone: every eligible print, once, with no queue and no other own order ahead.
   * Two own orders may both claim one print here, so never add these up; use `sharedFrontQty`.
   */
  frontOfQueueQty: Decimal;
  /** No external queue, but each print shared out once over our own orders on a side, by price then time. */
  sharedFrontQty: Decimal;
  queueAheadAtLive: Decimal | null;
  liveAt: number | null;
  outcome: ShadowOutcome;
  /** Set for every live order with unfilled quantity; for `open_at_end` it describes the recording so far. */
  missReason: MissReason | null;
  unknowable: Unknowable[];
  /** Unfilled quantity that did trade: `sharedFrontQty - filledQty`. Its markout runs from those prints. Gross of fees. */
  missedQty: Decimal;
  missedMarkout: Decimal | null;
  /** Unfilled quantity no print could have filled. Its markout, from going live, assumes a trade that never happened. */
  untradedQty: Decimal;
  untradedMarkout: Decimal | null;
}

/** `measured` and `unmeasured` count the prints of each order for missed quantity, and orders for untraded quantity. */
export interface MarkoutTotal {
  qty: Decimal;
  sum: Decimal;
  /** Null when nothing was measured, or when what was measured is too small to have a rounded value. */
  avgBps: string | null;
  measured: number;
  unmeasured: number;
}

export interface ShadowReport {
  horizonMs: number;
  orders: ShadowOrder[];
  counts: Record<ShadowOutcome, number>;
  missReasons: Record<MissReason, number>;
  submittedQty: Decimal;
  /** Orders with at least one `unknowable` flag. */
  unknowableOrders: number;
  /** Unfilled quantity of `open_at_end` orders: not final, though included in the miss counts and markouts. */
  openResidualQty: Decimal;
  /** Size of the distinct prints that reached the price of an order still live and unfilled in the replay. */
  eligiblePrintQty: Decimal;
  /** Prints without an aggressor that were eligible on both sides: the engine lets each side use them in full. */
  bothSidesPrints: number;
  /** Share of live quantity filled, in bps: back-of-queue model, and no external queue (`sharedFrontQty`). */
  fillRateBps: { pessimistic: string; frontOfQueue: string };
  /** Volume that traded without us. Positive: it would have gained. Negative: missing it avoided a loss. */
  missedMarkout: MarkoutTotal;
  /** Purely hypothetical, see `untradedQty`. Not comparable with the two print-anchored markouts. */
  untradedMarkout: MarkoutTotal;
  /**
   * Markout of the quantity that did fill, at the same horizon, from its source print, as the engine measured it.
   * Left out, as for the other two markouts: a horizon past the last book, which the engine marks at that book.
   */
  filledMarkout: { sum: Decimal; avgBps: string | null; measured: number };
}

interface Acc {
  side: Side;
  price: bigint;
  qty: bigint;
  filled: bigint;
  /** Filled quantity by the print it finally rests on, after any re-attribution. */
  sources: Map<string, bigint>;
  /** Part of `sources` already passed while walking the prints in venue order. */
  walked: bigint;
  /** Sum of all eligible prints, uncapped. */
  eligible: bigint;
  /** Prints that could have filled this order, in venue order. */
  reached: Print[];
  /** Prints this order would have used under `sharedFrontQty`, in venue order. */
  shared: Array<{ print: Print; qty: bigint }>;
  sharedQty: bigint;
  sentAt: number;
  liveAt: number | null;
  cancelAt: number | null;
  finalAt: number | null;
  queueAhead: bigint | null;
  rejected: boolean;
  cancelled: boolean;
  unknowable: Set<Unknowable>;
  queueHit: boolean;
}

const averageBps = (sum: bigint, base: bigint): string | null => (base === 0n ? null : bpsOf(sum, base).toString());

class MarkoutSum {
  private qty = 0n;
  private sum = 0n;
  private notional = 0n;
  private measured = 0;
  private unmeasured = 0;

  /** Add quantity traded at one instant. Value and base are rounded per part, as the engine does per fill. */
  add(side: Side, price: bigint, qty: bigint, mid: bigint | null): bigint | null {
    this.qty += qty;
    if (mid === null) {
      this.unmeasured++;
      return null;
    }
    const base = notional(price, qty);
    const change = notional(mid, qty) - base;
    const markout = side === 'buy' ? change : -change;
    this.sum += markout;
    this.notional += base;
    this.measured++;
    return markout;
  }

  total(): MarkoutTotal {
    return { qty: fmtQty(this.qty), sum: fmtMoney(this.sum), avgBps: averageBps(this.sum, this.notional), measured: this.measured, unmeasured: this.unmeasured };
  }
}

interface Print {
  id: string;
  at: number;
  seenAt: number;
  seq: number;
  price: bigint;
  size: bigint;
  aggressor: 'buy' | 'sell' | 'unknown';
}

/**
 * Walk the distinct accepted prints in venue order, with the engine's own eligibility rule. Reading the prints
 * instead of the queue entries matters: after a late print the engine re-orders and re-books, so summing its
 * queue entries counts volume twice, and it writes no entry at all for an order the print ran out before.
 *
 * An order stays eligible until its cancel or the print that completed it in the replay. `sharedQty` often fills
 * up sooner, because it ignores the queue; that ends only its claim on shared volume.
 */
function reaches(o: Acc, p: Print): boolean {
  return p.aggressor !== o.side && (o.side === 'buy' ? p.price <= o.price : p.price >= o.price);
}

/** Whether a print at our price happened from `from` to `to`, both included. `prints` must be in venue order. */
function reachedBetween(o: Acc, prints: readonly Print[], from: number, to: number): boolean {
  let lo = 0;
  let hi = prints.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (prints[m]!.at < from) lo = m + 1;
    else hi = m;
  }
  for (; lo < prints.length && prints[lo]!.at <= to; lo++) if (reaches(o, prints[lo]!)) return true;
  return false;
}

/** Whether a print at our price fell in play but outside the live interval. */
function missedByLatency(o: Acc, prints: readonly Print[]): boolean {
  return (o.liveAt !== null && reachedBetween(o, prints, o.sentAt, o.liveAt)) || (o.cancelAt !== null && o.finalAt !== null && reachedBetween(o, prints, o.cancelAt + 1, o.finalAt));
}

function allocatePrints(orders: Iterable<Acc>, prints: Print[]): { eligible: bigint; bothSides: number } {
  prints.sort((a, b) => a.at - b.at || a.seq - b.seq);
  const waiting = [...orders].filter((o) => o.liveAt !== null).sort((a, b) => a.liveAt! - b.liveAt!);
  let next = 0;
  let active: Acc[] = [];
  let eligible = 0n;
  let bothSides = 0;
  for (const p of prints) {
    while (next < waiting.length && waiting[next]!.liveAt! < p.at) active.push(waiting[next++]!);
    active = active.filter((o) => (o.cancelAt === null || p.at <= o.cancelAt) && o.walked < o.qty);
    let sides = 0;
    for (const side of ['buy', 'sell'] as const) {
      const hit = active.filter((o) => o.side === side && reaches(o, p));
      if (hit.length === 0) continue;
      sides++;
      // `active` is already in time order and the sort is stable, so equal prices keep time priority.
      hit.sort((a, b) => (a.price === b.price ? 0 : a.price > b.price === (side === 'buy') ? -1 : 1));
      let left = p.size;
      for (const o of hit) {
        o.eligible += p.size;
        o.reached.push(p);
        o.walked += o.sources.get(p.id) ?? 0n;
        if (p.aggressor === 'unknown') o.unknowable.add('aggressor_unknown');
        const qty = minBig(o.qty - o.sharedQty, left);
        if (qty <= 0n) continue;
        o.shared.push({ print: p, qty });
        o.sharedQty += qty;
        left -= qty;
      }
    }
    if (sides > 0) eligible += p.size;
    if (sides === 2) bothSides++;
  }
  return { eligible, bothSides };
}

interface Part {
  at: number;
  seenAt: number;
  qty: bigint;
}

/**
 * The prints behind the missed quantity of each order on one side, in venue order. Only volume that our orders would
 * have used without the queue, and that none of them filled, counts, and only once. An order takes what is left on the
 * prints of its own share first, earliest first. When another order filled that volume, the volume really missed is the print this
 * other order would have used without the queue, possibly by way of further orders. The shares prove that such a print
 * exists, and the total is the value of all queue-free fills less that of the real ones.
 */
function missedParts(orders: readonly Acc[]): Map<Acc, Part[]> {
  /** Quantity each order has on a print: what it filled, then also what is assigned here. */
  const users = new Map<string, Map<Acc, bigint>>();
  /** What all orders together would have used of a print without the queue, less what they did use and what is assigned. */
  const free = new Map<string, bigint>();
  const use = (p: Print, o: Acc, qty: bigint): void => {
    let by = users.get(p.id);
    if (!by) users.set(p.id, (by = new Map()));
    by.set(o, (by.get(o) ?? 0n) + qty);
  };
  for (const o of orders) {
    for (const p of o.reached) {
      const own = o.sources.get(p.id) ?? 0n;
      addTo(free, p.id, -own);
      if (own > 0n) use(p, o, own);
    }
    for (const { print, qty } of o.shared) addTo(free, print.id, qty);
  }
  const found = new Map<Acc, Map<Print, bigint>>();
  const left = new Map<Acc, bigint>();
  const assign = (o: Acc, p: Print, qty: bigint): void => {
    const parts = found.get(o)!;
    parts.set(p, (parts.get(p) ?? 0n) + qty);
    addTo(free, p.id, -qty);
    left.set(o, left.get(o)! - qty);
  };
  for (const o of orders) {
    found.set(o, new Map());
    left.set(o, o.sharedQty - o.filled);
    for (const { print, qty } of o.shared) {
      const part = minBig(minBig(qty, free.get(print.id)!), left.get(o)!);
      if (part <= 0n) continue;
      assign(o, print, part);
      use(print, o, part);
    }
  }
  for (const o of orders) {
    while (left.get(o)! > 0n) {
      // Shortest chain of orders to a print with volume left. Each step: `order` gives up `via` and moves on.
      const steps: Array<{ order: Acc; from: number; via: Print | null }> = [{ order: o, from: -1, via: null }];
      const seen = new Set<Acc>([o]);
      let end: { step: number; print: Print } | null = null;
      for (let i = 0; i < steps.length && end === null; i++) {
        const { order } = steps[i]!;
        const print = order.reached.find((p) => free.get(p.id)! > 0n);
        if (print) end = { step: i, print };
        else {
          for (const p of order.reached) {
            for (const [other, qty] of users.get(p.id) ?? []) {
              if (qty <= 0n || seen.has(other)) continue;
              seen.add(other);
              steps.push({ order: other, from: i, via: p });
            }
          }
        }
      }
      if (end === null) throw new Error(`${fmtQty(left.get(o)!)} of missed volume rests on no print`);
      let qty = minBig(left.get(o)!, free.get(end.print.id)!);
      for (let i = end.step; steps[i]!.via; i = steps[i]!.from) qty = minBig(qty, users.get(steps[i]!.via!.id)!.get(steps[i]!.order)!);
      let to = end.print;
      for (let i = end.step; ; i = steps[i]!.from) {
        const { order, via } = steps[i]!;
        use(to, order, qty);
        if (!via) break;
        use(via, order, -qty);
        to = via;
      }
      assign(o, end.print, qty);
    }
  }
  return new Map([...found].map(([o, parts]) => [o, [...parts].map(([p, qty]) => ({ at: p.at, seenAt: p.seenAt, seq: p.seq, qty })).sort((a, b) => a.at - b.at || a.seq - b.seq)]));
}

function addTo(totals: Map<string, bigint>, key: string, qty: bigint): void {
  totals.set(key, (totals.get(key) ?? 0n) + qty);
}

export function shadowReport(entries: readonly LedgerEntry[], horizonMs: number): ShadowReport {
  if (!Number.isInteger(horizonMs) || horizonMs <= 0) throw new RangeError(`horizonMs must be a positive integer, got ${horizonMs}`);
  const orders = new Map<string, Acc>();
  /** Observed mids, once sorted in venue-time order. */
  const mids: Array<{ at: number; seenAt: number; mid: bigint }> = [];
  const prints: Print[] = [];
  let endAt = Number.NEGATIVE_INFINITY;
  const fills: Array<{ target: number; markout: bigint; notional: bigint }> = [];
  const get = (id: string): Acc => {
    const o = orders.get(id);
    if (!o) throw new Error(`ledger names order ${id} before order_submitted`);
    return o;
  };

  for (const e of entries) {
    endAt = Math.max(endAt, e.simTime);
    switch (e.type) {
      case 'observation':
        if (e.kind === 'book' && e.bestBid !== null && e.bestAsk !== null) {
          mids.push({ at: e.marketTime, seenAt: e.simTime, mid: (parsePrice(e.bestBid) + parsePrice(e.bestAsk)) / 2n });
        } else if (e.kind === 'trade' && e.price !== null && e.size !== null) {
          prints.push({ id: e.eventId, at: e.marketTime, seenAt: e.simTime, seq: e.seq, price: parsePrice(e.price), size: parseQty(e.size), aggressor: e.aggressor ?? 'unknown' });
        }
        break;
      case 'order_submitted':
        orders.set(e.orderId, {
          side: e.side, price: parsePrice(e.price), qty: parseQty(e.qty), filled: 0n, sources: new Map(), walked: 0n, eligible: 0n, reached: [], shared: [], sharedQty: 0n, sentAt: e.submittedAt, liveAt: null, cancelAt: null, finalAt: null, queueAhead: null,
          rejected: false, cancelled: false, unknowable: new Set(), queueHit: false,
        });
        break;
      case 'order_live': {
        const o = get(e.orderId);
        o.liveAt = e.liveAt;
        o.queueAhead = parseQty(e.queueAhead);
        break;
      }
      case 'order_rejected':
        if (e.rejectedBy === 'venue' && e.orderId !== null) get(e.orderId).rejected = true;
        break;
      case 'cancel_requested':
        get(e.orderId).cancelAt = e.expectedEffectiveAt;
        break;
      case 'cancel_effective': {
        const o = get(e.orderId);
        o.cancelled = true;
        o.finalAt = e.finalAt;
        break;
      }
      case 'fill': {
        const o = get(e.orderId);
        o.filled += parseQty(e.qty);
        addTo(o.sources, e.sourceTradeEventId, parseQty(e.qty));
        break;
      }
      case 'fill_reattributed': {
        const { sources } = get(e.orderId);
        addTo(sources, e.fromTradeEventId, -parseQty(e.qty));
        addTo(sources, e.toTradeEventId, parseQty(e.qty));
        break;
      }
      case 'queue_consumed':
        get(e.orderId).queueHit = true;
        break;
      case 'fill_uncertain':
        get(e.orderId).unknowable.add('stale_print');
        break;
      case 'outcome':
        if (e.horizonMs === horizonMs && e.status === 'measured' && e.markout !== null) {
          fills.push({ target: e.sourceMarketTime + horizonMs, markout: parsePrice(e.markout), notional: notional(parsePrice(e.fillPrice), parseQty(e.qty)) });
        }
        break;
      default:
        break;
    }
  }
  const tape = allocatePrints(orders.values(), prints);
  mids.sort((a, b) => a.at - b.at);
  const lastMidAt = mids[mids.length - 1]?.at ?? Number.NEGATIVE_INFINITY;
  /**
   * The engine's rule for its own fills: the latest mid at or before `t` in venue time, out of the books seen by the
   * time the horizon has passed. Null when no book reaches `t`, so nothing is extrapolated.
   */
  const midAt = (t: number, seenAt: number): bigint | null => {
    if (t > lastMidAt) return null;
    const by = Math.max(t, seenAt);
    let lo = 0;
    let hi = mids.length;
    while (lo < hi) {
      const m = (lo + hi) >>> 1;
      if (mids[m]!.at <= t) lo = m + 1;
      else hi = m;
    }
    // The sort is stable: of two books with one venue time, the one seen later wins, as in the engine.
    while (lo > 0 && mids[lo - 1]!.seenAt > by) lo--;
    return lo > 0 ? mids[lo - 1]!.mid : null;
  };

  const counts: Record<ShadowOutcome, number> = { filled: 0, partial: 0, missed: 0, open_at_end: 0, rejected_by_venue: 0, never_live: 0 };
  const missReasons: Record<MissReason, number> = { undecidable_stale_print: 0, queue_not_cleared: 0, exhausted_ahead: 0, insufficient_volume: 0, outside_live_interval: 0, price_not_traded: 0 };
  let submitted = 0n;
  let live = 0n;
  let filled = 0n;
  let front = 0n;
  let openResidual = 0n;
  let unknowableOrders = 0;
  const missed = new MarkoutSum();
  const untraded = new MarkoutSum();
  const filledCovered = fills.filter((f) => f.target <= lastMidAt);
  const filledSum = filledCovered.reduce((s, f) => s + f.markout, 0n);
  const filledNotional = filledCovered.reduce((s, f) => s + f.notional, 0n);
  /** Adds each part to `total`. Returns the markout of the order, null if the horizon of any part is not covered. */
  const markout = (total: MarkoutSum, o: Acc, parts: readonly Part[]): bigint | null => {
    let sum: bigint | null = 0n;
    for (const p of parts) {
      const part = total.add(o.side, o.price, p.qty, midAt(p.at + horizonMs, p.seenAt));
      sum = sum === null || part === null ? null : sum + part;
    }
    return sum;
  };
  const inTurn = [...orders.values()].filter((o) => o.liveAt !== null).sort((a, b) => a.liveAt! - b.liveAt!);
  for (const [orderId, o] of orders) {
    // Removing the external queue can only add fills, so less than was booked means the two disagree on eligibility.
    if (o.sharedQty < o.filled) throw new Error(`order ${orderId} filled ${fmtQty(o.filled)} but only ${fmtQty(o.sharedQty)} of eligible prints reached it`);
    if (o.walked !== o.filled) throw new Error(`order ${orderId} filled ${fmtQty(o.filled)} but only ${fmtQty(o.walked)} rests on prints eligible for it`);
  }
  const missedBy = new Map((['buy', 'sell'] as const).flatMap((side) => [...missedParts(inTurn.filter((o) => o.side === side))]));
  const out: ShadowOrder[] = [];
  for (const [orderId, o] of orders) {
    submitted += o.qty;
    const remaining = o.qty - o.filled;
    const frontQty = minBig(o.qty, o.eligible);
    let outcome: ShadowOutcome;
    if (o.rejected) outcome = 'rejected_by_venue';
    else if (o.liveAt === null) outcome = 'never_live';
    else if (remaining === 0n) outcome = 'filled';
    else if (!o.cancelled) outcome = 'open_at_end';
    else outcome = o.filled > 0n ? 'partial' : 'missed';
    counts[outcome]++;

    let missReason: MissReason | null = null;
    let missedMarkout: bigint | null = null;
    let untradedMarkout: bigint | null = null;
    const missedQty = o.sharedQty - o.filled;
    const untradedQty = o.liveAt === null ? 0n : o.qty - o.sharedQty;
    // From the tape: the engine logs nothing for a print it saw before the order existed.
    if (o.liveAt !== null && reachedBetween(o, prints, o.liveAt, o.liveAt)) o.unknowable.add('activation_tie');
    // The engine lets a print win against a cancel of the same millisecond. An order completed earlier is not affected.
    if (o.reached.some((p) => p.at === o.cancelAt)) o.unknowable.add('cancel_tie');
    if (o.cancelled && remaining > 0n && o.finalAt !== null && o.finalAt > endAt) o.unknowable.add('cancel_not_final');
    if (o.unknowable.size > 0) unknowableOrders++;
    if (o.liveAt !== null) {
      live += o.qty;
      filled += o.filled;
      front += o.sharedQty;
    }
    if (o.liveAt !== null && remaining > 0n) {
      if (outcome === 'open_at_end') openResidual += remaining;
      if (o.unknowable.has('stale_print')) missReason = 'undecidable_stale_print';
      // A partial fill had its queue cleared, so the queue is not why the rest is open.
      else if (o.filled > 0n) missReason = missedByLatency(o, prints) ? 'outside_live_interval' : 'insufficient_volume';
      else if (o.queueHit) missReason = 'queue_not_cleared';
      else if (o.eligible > 0n) missReason = 'exhausted_ahead';
      else missReason = missedByLatency(o, prints) ? 'outside_live_interval' : 'price_not_traded';
      missReasons[missReason]++;
      if (missedQty > 0n) missedMarkout = markout(missed, o, missedBy.get(o)!);
      if (untradedQty > 0n) {
        untradedMarkout = markout(untraded, o, [{ at: o.liveAt, seenAt: o.liveAt, qty: untradedQty }]);
      }
    }
    out.push({
      orderId, side: o.side, price: fmtMoney(o.price), qty: fmtQty(o.qty), filledQty: fmtQty(o.filled), frontOfQueueQty: fmtQty(frontQty),
      sharedFrontQty: fmtQty(o.sharedQty),
      queueAheadAtLive: o.queueAhead === null ? null : fmtQty(o.queueAhead), liveAt: o.liveAt, outcome, missReason,
      unknowable: [...o.unknowable].sort(),
      missedQty: fmtQty(missedQty), missedMarkout: missedMarkout === null ? null : fmtMoney(missedMarkout),
      untradedQty: fmtQty(untradedQty), untradedMarkout: untradedMarkout === null ? null : fmtMoney(untradedMarkout),
    });
  }
  return {
    horizonMs,
    orders: out,
    counts,
    missReasons,
    submittedQty: fmtQty(submitted),
    unknowableOrders,
    openResidualQty: fmtQty(openResidual),
    eligiblePrintQty: fmtQty(tape.eligible),
    bothSidesPrints: tape.bothSides,
    fillRateBps: { pessimistic: bpsOf(filled, live).toString(), frontOfQueue: bpsOf(front, live).toString() },
    missedMarkout: missed.total(),
    untradedMarkout: untraded.total(),
    filledMarkout: { sum: fmtMoney(filledSum), avgBps: averageBps(filledSum, filledNotional), measured: filledCovered.length },
  };
}

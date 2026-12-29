import { BPS_DENOM, QTY_SCALE, feeOn, maxBig, mulDivCeil, notional } from '../core/money.js';
import type { NewOrder } from '../execution/paper.js';
import { RiskGate } from '../risk/gate.js';
import { checkId, isOpen, type Limits, type ManagerView, type Quote } from './model.js';

const DAY = 86_400_000;

export function validateLimits(limits: Limits): void {
  for (const key of ['minPrice', 'maxPrice', 'maxOrderValue', 'maxOrderQty', 'maxPosition', 'tickSize',
    'lotSize', 'maxLoss', 'maxDrawdown'] as const) {
    if (typeof limits?.[key] !== 'bigint' || limits[key] <= 0n) throw new RangeError('missing or invalid ' + key);
  }
  for (const key of ['maxOpenOrders', 'maxOrdersPerMinute', 'maxAgeMs', 'maxClockSkewMs'] as const) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] <= 0) throw new RangeError('missing or invalid ' + key);
  }
  if (typeof limits.feeBps !== 'bigint' || limits.feeBps < 0n || limits.feeBps >= BPS_DENOM) throw new RangeError('invalid feeBps');
  if (limits.minPrice > limits.maxPrice) throw new RangeError('inverted price limits');
  if (limits.cancelAfterMs !== undefined && (!Number.isSafeInteger(limits.cancelAfterMs) || limits.cancelAfterMs <= 0)) {
    throw new RangeError('invalid cancelAfterMs');
  }
}

/** Values are sampled at reconciliations. UTC rollover never clears a stop or resets the high water mark. */
export function markRisk(view: ManagerView, limits: Limits, quote: Quote): void {
  const { now, venueTime, observedAt, bestBid, bestAsk } = quote;
  if (![now, observedAt, venueTime].every((t) => Number.isSafeInteger(t) && t >= 0) ||
      now < view.lastTime || observedAt < (view.lastQuoteAt ?? 0) || observedAt > now ||
      Math.abs(venueTime - observedAt) > limits.maxClockSkewMs) {
    throw new Error('clock drift or invalid time');
  }
  if (now - observedAt > limits.maxAgeMs) throw new Error('stale quote');
  if (typeof bestBid !== 'bigint' || typeof bestAsk !== 'bigint' || bestBid <= 0n || bestBid >= bestAsk ||
      bestBid % limits.tickSize || bestAsk % limits.tickSize) throw new Error('invalid book');

  if (Math.floor(now / DAY) !== Math.floor(view.lastTime / DAY)) view.dayStartEquity = view.equity;
  view.lastTime = now;
  view.lastQuoteAt = observedAt;
  view.equity = view.cash + notional(bestBid, view.inventory);
  view.peakEquity = maxBig(view.peakEquity, view.equity);
  const gate = new RiskGate(limits);
  if (gate.checkLoss(view.equity - view.dayStartEquity, now)) view.stopped ??= 'daily loss limit';
  if (view.peakEquity - view.equity >= limits.maxDrawdown) view.stopped ??= 'drawdown limit';
}

export function checkIntent(order: NewOrder, view: ManagerView, limits: Limits, book: Quote): void {
  checkId(order.clientId);
  if (order.side !== 'buy' && order.side !== 'sell') throw new RangeError('invalid side');
  if (typeof order.price !== 'bigint' || typeof order.qty !== 'bigint') throw new RangeError('invalid order units');
  const open = view.orders.filter(isOpen);
  if (open.length >= limits.maxOpenOrders) throw new Error('open order limit');
  if (view.orders.filter((o) => o.submittedAt > book.now - 60_000).length >= limits.maxOrdersPerMinute) {
    throw new Error('order rate limit');
  }
  // Reserve each lot separately so even many small partial fills can pay their rounded fees.
  const reserve = (price: bigint, qty: bigint): bigint => {
    const lot = mulDivCeil(price, limits.lotSize, QTY_SCALE);
    return (lot + feeOn(lot, limits.feeBps)) * (qty / limits.lotSize);
  };
  let openBuyQty = 0n;
  let openSellQty = 0n;
  let available = view.cash;
  for (const other of open) {
    const remaining = other.qty - other.filledQty;
    if (other.side === 'buy') {
      openBuyQty += remaining;
      available -= reserve(other.price, remaining);
    } else openSellQty += remaining;
    if (order.side !== other.side && (order.side === 'buy' ? order.price >= other.price : order.price <= other.price)) {
      throw new Error('would cross own order');
    }
  }
  const verdict = new RiskGate(limits).checkOrder(order, { inventory: view.inventory, openBuyQty, openSellQty });
  if (!verdict.ok) throw new Error(verdict.reason);
  if (order.price < limits.minPrice || order.price > limits.maxPrice) throw new Error('price limits');
  if (order.side === 'buy' ? order.price >= book.bestAsk : order.price <= book.bestBid) throw new Error('post-only order crosses book');
  if (notional(order.price, order.qty) > limits.maxOrderValue) throw new Error('order value limit');
  if (notional(order.price, limits.lotSize) === 0n) throw new Error('lot value below money precision');
  if (order.side === 'buy' && reserve(order.price, order.qty) > available) throw new Error('insufficient cash');
  if (order.side === 'sell' && order.qty > view.inventory - openSellQty) throw new Error('insufficient inventory');
}

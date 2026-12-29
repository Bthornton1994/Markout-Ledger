/** One simulated spot pair. Prices, quantities and cash use the replay engine's bigint scales. */
import type { NewOrder } from '../execution/paper.js';
import type { Mark } from '../portfolio/accounting.js';
import type { RiskConfig } from '../risk/gate.js';

export interface Limits extends RiskConfig {
  feeBps: bigint;
  minPrice: bigint;
  maxPrice: bigint;
  maxOrderValue: bigint;
  maxDrawdown: bigint;
  maxOpenOrders: number;
  maxOrdersPerMinute: number;
  maxAgeMs: number;
  maxClockSkewMs: number;
  /** Opt into venue-enforced account-wide cancellation in the simulator. */
  cancelAfterMs?: number;
}

export interface Quote extends Mark {
  now: number;
  observedAt: number;
  venueTime: number;
}

export type VenueState = 'acknowledged' | 'partially_filled' | 'cancel_pending' | 'filled' | 'cancelled' | 'rejected';
export interface VenueOrder extends NewOrder {
  state: VenueState;
  filledQty: bigint;
}

export interface ManagedOrder extends NewOrder {
  state: VenueState | 'pending' | 'unknown';
  submittedAt: number;
  filledQty: bigint;
}

export interface Fill {
  executionId: string;
  clientId: string;
  price: bigint;
  qty: bigint;
  fee: bigint;
}

export interface Account<Order> {
  orders: Order[];
  fills: Fill[];
  cash: bigint;
  inventory: bigint;
  fees: bigint;
}

export interface ManagerView extends Account<ManagedOrder> {
  lastTime: number;
  /** Absent before the first valid quote and in older journals. */
  lastQuoteAt?: number;
  dayStartEquity: bigint;
  peakEquity: bigint;
  equity: bigint;
  stopped: string | null;
}

export interface CancelTimer {
  armedBy: string;
  observedAt: number;
  renewedAt: number;
  expiresAt: number;
  trigger: 'venue timeout' | 'venue clock fault' | null;
}

export interface VenueAccount extends Account<VenueOrder> {
  cancelTimer?: CancelTimer;
}

/** Two independent views in one offline fixture. Each side commits its changes separately. */
export interface Simulation {
  accountId: string;
  initialCash: bigint;
  limits: Limits;
  writer: string | null;
  manager: ManagerView;
  venue: VenueAccount;
}

export function requireHeartbeat(state: Simulation, writer: string): void {
  if (state.limits.cancelAfterMs === undefined) return;
  const timer = state.venue.cancelTimer;
  if (timer?.trigger) throw new Error(timer.trigger);
  if (timer?.armedBy !== writer) throw new Error('venue heartbeat required');
}

export function isOpen(order: ManagedOrder | VenueOrder): boolean {
  return order.state !== 'filled' && order.state !== 'cancelled' && order.state !== 'rejected';
}

export function checkId(id: string): void {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) throw new RangeError('invalid identifier');
}

export function sameIntent(a: NewOrder, b: NewOrder): boolean {
  return a.clientId === b.clientId && a.side === b.side && a.price === b.price && a.qty === b.qty;
}

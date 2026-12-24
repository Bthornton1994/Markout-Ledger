/**
 * The evaluation command's config file: which market-maker variants to compare, and the costs, latencies, order
 * size and limits assumed for them. It is the user's claim. Checking its shape does not show that any value
 * matches a venue or an account. Every field is required, so no value is filled in silently. See docs/EVALUATION.md.
 */
import { DeterministicController } from '../controller/deterministic.js';
import { canonicalJson, sha256Hex } from '../core/hash.js';
import { fmtMoney, fmtPrice, fmtQty, parseMoney, parsePrice, parseQty } from '../core/money.js';
import type { FixtureHeader } from '../market/events.js';
import { MarketMakerPolicy } from '../policy/market-maker.js';
import { DEFAULT_BASE, DEFAULT_POLICY } from '../scenarios.js';
import { parseJson } from './json.js';
import type { Candidate } from './walk-forward.js';

export const EVALUATION_CONFIG_VERSION = 1;

export interface CandidateConfig {
  id: string;
  /** Distance of each quote from the mid, before steering. */
  halfSpreadBps: number;
  /** Run with the deterministic controller. */
  steered: boolean;
}

/** Amounts are decimal strings, as everywhere on this project's wire formats. */
export interface EvaluationConfig {
  schemaVersion: typeof EVALUATION_CONFIG_VERSION;
  /** Where the values come from, in the user's words. Copied to the report, never interpreted. */
  note: string;
  makerFeeBps: number;
  placementCost: string;
  cancelCost: string;
  orderLatencyMs: number;
  cancelLatencyMs: number;
  maxStalenessMs: number;
  orderQty: string;
  maxPosition: string;
  maxLoss: string;
  candidates: CandidateConfig[];
}

const MAX_LATENCY_MS = 60_000;
/** The controller may widen a quote 4x; at 4 x 1000 bps a bid is still above zero. */
const MAX_HALF_SPREAD_BPS = 1000;

type Fields = Record<string, unknown>;
type Check = (value: unknown, name: string) => void;

const shown = (v: unknown): string => JSON.stringify(v) ?? String(v);

function integer(min: number, max: number, why = ''): Check {
  return (v, name) => {
    if (typeof v !== 'number') throw new RangeError(`${name} must be a number, got ${shown(v)}`);
    if (!Number.isInteger(v) || v < min || v > max) throw new RangeError(`${name} must be a whole number from ${min} to ${max}${why}, got ${v}`);
  };
}

function amount(parse: (text: string) => bigint, zeroAllowed: boolean): Check {
  return (v, name) => {
    if (typeof v !== 'string') throw new RangeError(`${name} must be a decimal in quotes, such as "0.001", got ${shown(v)}`);
    let parsed: bigint;
    try {
      parsed = parse(v);
    } catch (err) {
      throw new RangeError(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (parsed < 0n || (parsed === 0n && !zeroAllowed)) throw new RangeError(`${name} must be ${zeroAllowed ? 'zero or more' : 'above zero'}, got ${v}`);
  };
}

const CANDIDATE_FIELDS: Record<keyof CandidateConfig, Check> = {
  id: (v, name) => {
    if (typeof v !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(v)) throw new RangeError(`${name} must be 1 to 64 letters, digits, dots, dashes or underscores, got ${shown(v)}`);
  },
  halfSpreadBps: integer(1, MAX_HALF_SPREAD_BPS),
  steered: (v, name) => {
    if (typeof v !== 'boolean') throw new RangeError(`${name} must be true or false, got ${shown(v)}`);
  },
};

const FIELDS: Record<keyof EvaluationConfig, Check> = {
  schemaVersion: (v, name) => {
    if (v !== EVALUATION_CONFIG_VERSION) throw new RangeError(`${name} must be ${EVALUATION_CONFIG_VERSION}, got ${shown(v)}`);
  },
  note: (v, name) => {
    if (typeof v !== 'string' || v.trim() === '') throw new RangeError(`${name} must say where the values come from, got ${shown(v)}`);
  },
  makerFeeBps: integer(0, 10_000, ' (round a fractional rate up; enter a rebate as 0)'),
  placementCost: amount(parseMoney, true),
  cancelCost: amount(parseMoney, true),
  orderLatencyMs: integer(0, MAX_LATENCY_MS),
  cancelLatencyMs: integer(0, MAX_LATENCY_MS),
  // The engine refuses a markout horizon shorter than the staleness limit.
  maxStalenessMs: integer(0, DEFAULT_BASE.outcomeHorizonsMs[0]!, ', the shortest markout horizon'),
  orderQty: amount(parseQty, false),
  maxPosition: amount(parseQty, false),
  maxLoss: amount(parseMoney, false),
  candidates: (v, name) => {
    if (!Array.isArray(v) || v.length === 0) throw new RangeError(`${name} must be a list with at least one entry, got ${shown(v)}`);
    v.forEach((c, i) => checkFields(c, CANDIDATE_FIELDS, `${name}[${i}]`));
  },
};

function checkFields(value: unknown, fields: Record<string, Check>, at: string): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new RangeError(`${at || 'the config'} must be an object, got ${shown(value)}`);
  const name = (key: string): string => (at ? `${at}.${key}` : key);
  // Unknown keys first: a misspelt key is also a missing one, and this message names what was typed.
  for (const key of Object.keys(value)) if (!Object.hasOwn(fields, key)) throw new RangeError(`unknown key ${name(key)}; known: ${Object.keys(fields).join(', ')}`);
  for (const [key, check] of Object.entries(fields)) {
    if (!Object.hasOwn(value, key)) throw new RangeError(`${name(key)} is missing`);
    check((value as Fields)[key], name(key));
  }
}

/** Parse and check a config file's text. Throws a RangeError naming the field and the offending value. */
export function parseEvaluationConfig(text: string): EvaluationConfig {
  let value: unknown;
  try {
    value = parseJson(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new RangeError(err instanceof SyntaxError ? `not valid JSON: ${why}` : why);
  }
  checkFields(value, FIELDS, '');
  const c = value as EvaluationConfig;
  if (parseQty(c.maxPosition) < parseQty(c.orderQty)) throw new RangeError(`maxPosition ${c.maxPosition} is below orderQty ${c.orderQty}: no order could be placed`);
  if (parseMoney(c.maxLoss) > DEFAULT_BASE.initialCash) throw new RangeError(`maxLoss ${c.maxLoss} is above the paper account's starting cash of ${fmtMoney(DEFAULT_BASE.initialCash)}`);
  c.candidates.forEach((x, i) => {
    for (const [j, y] of c.candidates.slice(0, i).entries()) {
      if (x.id === y.id) throw new RangeError(`candidates[${i}].id repeats candidates[${j}].id: ${x.id}`);
      if (x.halfSpreadBps === y.halfSpreadBps && x.steered === y.steered) throw new RangeError(`candidates[${i}] (${x.id}) is the same strategy as candidates[${j}] (${y.id})`);
    }
  });
  return c;
}

/** Hash of the parsed values with sorted keys, so white space, line endings and key order do not change it. */
export function evaluationConfigHash(config: EvaluationConfig): string {
  return sha256Hex(canonicalJson(config));
}

type Grid = Pick<FixtureHeader, 'tickSize' | 'lotSize'>;

function grid(g: Grid): { tickSize: bigint; lotSize: bigint } {
  const [tickSize, lotSize] = [parsePrice(g.tickSize), parseQty(g.lotSize)];
  if (tickSize <= 0n || lotSize <= 0n) throw new RangeError(`the fixture's tick and lot must be above zero, got ${g.tickSize} and ${g.lotSize}`);
  return { tickSize, lotSize };
}

/**
 * The project's market maker with the config's values, on the price and size grid the sessions were recorded with.
 * Clocks, markout horizons, starting cash, book age limit and requote threshold stay at the project's values, which
 * are those of the recorded scenario in docs/M2_DATA_CONTRACT.md section 8.6.
 */
export function candidatesFromConfig(c: EvaluationConfig, header: Grid): Candidate[] {
  const g = grid(header);
  const orderQty = parseQty(c.orderQty);
  if (orderQty % g.lotSize !== 0n) throw new RangeError(`orderQty ${c.orderQty} is not a multiple of the fixture's lot ${fmtQty(g.lotSize)}`);
  return c.candidates.map(({ id, halfSpreadBps, steered }): Candidate => {
    const policy = { ...DEFAULT_POLICY, ...g, baseHalfSpreadBps: BigInt(halfSpreadBps), baseQuoteQty: orderQty };
    return {
      id,
      strategy: {
        policy: 'MarketMakerPolicy',
        controller: steered ? 'DeterministicController' : 'none',
        ...Object.fromEntries(Object.entries(policy).map(([key, value]) => [key, typeof value === 'bigint' ? value.toString() : value])),
      },
      build: () => ({
        policy: new MarketMakerPolicy(policy),
        controller: steered ? new DeterministicController() : null,
        config: {
          ...DEFAULT_BASE,
          runId: id,
          label: id,
          steering: steered ? 'enabled' : 'disabled',
          maxStalenessMs: c.maxStalenessMs,
          execution: {
            ...g,
            orderLatencyMs: c.orderLatencyMs,
            cancelLatencyMs: c.cancelLatencyMs,
            makerFeeBps: BigInt(c.makerFeeBps),
            placementCost: parseMoney(c.placementCost),
            cancelCost: parseMoney(c.cancelCost),
          },
          // The controller never quotes more than orderQty, so that is also the largest single order.
          risk: { ...g, maxPosition: parseQty(c.maxPosition), maxOrderQty: orderQty, maxLoss: parseMoney(c.maxLoss) },
        },
      }),
    };
  });
}

/** This project's synthetic defaults as a config: three quoted widths, unsteered and steered. */
export function defaultEvaluationConfig(): EvaluationConfig {
  const { execution: e, risk } = DEFAULT_BASE;
  return {
    schemaVersion: EVALUATION_CONFIG_VERSION,
    note: 'synthetic defaults of this project (src/scenarios.ts), chosen for readable test runs',
    makerFeeBps: Number(e.makerFeeBps),
    placementCost: fmtMoney(e.placementCost),
    cancelCost: fmtMoney(e.cancelCost),
    orderLatencyMs: e.orderLatencyMs,
    cancelLatencyMs: e.cancelLatencyMs,
    maxStalenessMs: DEFAULT_BASE.maxStalenessMs,
    orderQty: fmtQty(DEFAULT_POLICY.baseQuoteQty),
    maxPosition: fmtQty(risk.maxPosition),
    maxLoss: fmtMoney(risk.maxLoss),
    candidates: [5, 8, 12].flatMap((halfSpreadBps) => [false, true].map((steered) => ({ id: `mm-${halfSpreadBps}bps-${steered ? 'steered' : 'unsteered'}`, halfSpreadBps, steered }))),
  };
}

/** One line for the summary: the grid is the fixture's, everything else is assumed. */
export function describeGrid(g: Grid): string {
  const { tickSize, lotSize } = grid(g);
  return `tick ${fmtPrice(tickSize)}, lot ${fmtQty(lotSize)}`;
}

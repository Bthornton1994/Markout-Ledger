/**
 * Strict reader for recorded sessions. The project's loader converts fields as it goes: a `null` seq becomes 0 and a
 * missing eventId the text "undefined", and from then on nobody can tell that the file did not have them.
 */
import { parseFixture, type Fixture } from '../market/events.js';
import { parseJson } from './json.js';

const checked = new WeakSet<Fixture>();

function deepFreeze(x: unknown): void {
  if (typeof x !== 'object' || x === null) return;
  Object.values(x).forEach(deepFreeze);
  Object.freeze(x);
}

function checkEventFields(line: string): void {
  const e = parseJson(line) as Record<string, unknown> | null;
  if (e === null || typeof e !== 'object') throw new Error('not an event');
  const need = (ok: boolean, name: string, what: string, value: unknown): void => {
    if (!ok) throw new Error(`${name} must be ${what}, got ${value === undefined ? 'nothing' : JSON.stringify(value)}`);
  };
  for (const key of ['seq', 'obsTime', 'marketTime']) need(Number.isSafeInteger(e[key]), key, 'a whole number', e[key]);
  if (e.blockNumber !== undefined) need(Number.isSafeInteger(e.blockNumber), 'blockNumber', 'a whole number', e.blockNumber);
  for (const key of ['eventId', 'symbol', 'venue', ...(e.type === 'trade' ? ['tradeId'] : [])]) need(typeof e[key] === 'string' && e[key].trim() !== '', key, 'a text that is not blank', e[key]);
  const amounts = (x: Record<string, unknown> | null | undefined, where: string): void => {
    for (const key of ['price', 'size']) need(typeof x?.[key] === 'string', where + key, 'a decimal text', x?.[key]);
  };
  if (e.type === 'trade') amounts(e, '');
  else if (e.type === 'book') {
    for (const side of ['bids', 'asks']) {
      const levels = e[side];
      need(Array.isArray(levels), side, 'a list', levels);
      (levels as Array<Record<string, unknown> | null>).forEach((level, i) => amounts(level, `${side}[${i}].`));
    }
  }
}

/** The loader checks the rest of the header, but not that the file says what it is and what its times mean. */
function checkHeaderFields({ symbol, venue, provenance, priceScale, qtyScale }: Fixture['header']): void {
  for (const [name, value] of Object.entries({ priceScale, qtyScale })) {
    if (typeof value !== 'number') throw new Error(`header: ${name} must be a number, got ${JSON.stringify(value)}`);
  }
  const texts: Record<string, unknown> = {
    symbol,
    venue,
    'provenance.description': provenance.description,
    'provenance.timeBasis.obsTime': provenance.timeBasis?.obsTime,
    'provenance.timeBasis.marketTime': provenance.timeBasis?.marketTime,
  };
  for (const [name, value] of Object.entries(texts)) {
    if (typeof value !== 'string' || value.trim() === '') throw new Error(`header: ${name} must be a text that is not blank, got ${value === undefined ? 'nothing' : JSON.stringify(value)}`);
  }
}

/** Reads the text of a fixture file after checking every field the loader would convert or choke on. Errors name the line. */
export function parseRecording(text: string): Fixture {
  let header = true;
  for (const [i, line] of text.split('\n').entries()) {
    if (line.trim() === '') continue;
    try {
      if (header) parseJson(line);
      else checkEventFields(line);
    } catch (err) {
      throw new Error(`line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
    }
    header = false;
  }
  const fixture = parseFixture(text);
  checkHeaderFields(fixture.header);
  // Frozen down to the price levels, so that what was checked is what gets evaluated.
  deepFreeze(fixture);
  checked.add(fixture);
  return fixture;
}

/** Whether this very object came from `parseRecording`. A copy did not. */
export function isCheckedRecording(fixture: Fixture): boolean {
  return checked.has(fixture);
}

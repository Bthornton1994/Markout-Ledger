import { linkSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { sha256Hex } from '../core/hash.js';
import { QTY_SCALE } from '../core/money.js';
import { checkId, type Simulation } from './model.js';

interface Frame {
  /** Unmarked simulator frames used millionths before the precision migration. */
  qtyScale?: string;
  revision: number;
  event: string;
  state: Simulation;
}

/**
 * Small local fault simulations only. Publish a flushed immutable snapshot under the next
 * revision with an exclusive hard link. Two processes observing the same revision cannot
 * both commit. A loser must read again and recheck its writer token before trying anything.
 */
export class Journal {
  private readonly dir: string;
  constructor(root: string, private readonly accountId: string) {
    checkId(accountId);
    this.dir = join(root, 'account-' + accountId);
  }

  create(state: Simulation): void {
    mkdirSync(this.dir);
    this.commit({ revision: 1, event: 'created', state });
  }

  private commit(frame: Frame): void {
    const body = JSON.stringify({ ...frame, qtyScale: String(QTY_SCALE) }, (_, value) =>
      typeof value === 'bigint' ? { units: value.toString() } : value);
    const temp = join(this.dir, randomUUID() + '.tmp');
    writeFileSync(temp, sha256Hex(body) + '\n' + body, { flag: 'wx', flush: true, mode: 0o600 });
    try {
      linkSync(temp, join(this.dir, frame.revision + '.frame'));
    } finally {
      unlinkSync(temp);
    }
  }

  private latest(): Frame {
    const files = readdirSync(this.dir).filter((name) => name.endsWith('.frame'));
    const revision = files.length;
    if (!revision || files.some((name) => !/^[1-9]\d*\.frame$/.test(name) || parseInt(name, 10) > revision)) {
      throw new Error('missing account journal revision');
    }
    const text = readFileSync(join(this.dir, revision + '.frame'), 'utf8');
    const body = text.slice(65);
    if (text.slice(0, 65) !== sha256Hex(body) + '\n') throw new Error('corrupt account journal');
    const frame: Frame = JSON.parse(body, (_, value) =>
      value && typeof value.units === 'string' ? BigInt(value.units) : value);
    if (frame.revision !== revision || frame.state.accountId !== this.accountId) throw new Error('account journal mismatch');
    const scale = frame.qtyScale === undefined ? '1000000' : frame.qtyScale;
    if (scale !== String(QTY_SCALE)) throw new Error('incompatible journal quantity scale');
    return frame;
  }

  read(): Simulation {
    return this.latest().state;
  }

  /** A poll can skip publication, or record a timer trigger in place of the attempted event. */
  update(event: string, change: (state: Simulation) => void | false | { event: string }): Simulation {
    const { revision, state } = this.latest();
    const result = change(state);
    if (result === false) return state;
    this.commit({ revision: revision + 1, event: result?.event ?? event, state });
    return state;
  }

  asWriter(token: string, event: string, change: (state: Simulation) => void): Simulation {
    return this.update(event, (state) => {
      if (state.writer !== token) throw new Error('stale account writer');
      change(state);
    });
  }
}

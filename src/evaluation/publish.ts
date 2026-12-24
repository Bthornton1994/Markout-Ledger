/** Writing a report of several files, so that a failure leaves the files of an earlier run as they were. */
import { mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A folder inside the output folder, present only while a run replaces its files. Creating it is the lock: only one
 * process can. It also holds the new files until they move out, and the old ones until all have moved.
 */
export const LOCK_NAME = '.evaluation.lock';
/** Replacing the files takes milliseconds, so a lock that lasts longer was left by a killed run. */
const LOCK_WAIT_MS = 5000;

export interface PublishOptions {
  waitMs?: number;
  /** File operations, replaceable to test failures. */
  rename?: (from: string, to: string) => void;
  remove?: (folder: string) => void;
}

/** Throws when the answer cannot be had, where `existsSync` would say no. */
function exists(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false }) !== undefined;
}

function waitUntil(done: () => boolean, waitMs: number): boolean {
  const deadline = performance.now() + waitMs;
  while (!done()) {
    if (performance.now() >= deadline) return false;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  return true;
}

/** Throws when writing `names` to `dir` would replace one of `inputs`, under whatever name or link it was given. */
export function checkNotInputs(dir: string, names: readonly string[], inputs: readonly string[]): void {
  for (const name of names) {
    const target = statSync(join(dir, name), { throwIfNoEntry: false, bigint: true });
    for (const input of target ? inputs : []) {
      const source = statSync(input, { throwIfNoEntry: false, bigint: true });
      if (source && source.dev === target!.dev && source.ino === target!.ino) throw new RangeError(`the report would replace the input file ${input}; choose another output folder`);
    }
  }
}

/**
 * What to do with a lock folder that was left behind. The last `.new` file leaves it only when all are in place, so
 * without one the report outside is complete, and an old file still in there must not be put back. With one, files
 * that existed before are in there as `.old` once moved, and those that did not are marked `.none` beforehand.
 */
export function recovery(dir: string, list: (folder: string) => string[] = readdirSync): string {
  const folder = join(dir, LOCK_NAME);
  let left: string[] | null;
  try {
    left = statSync(folder).isDirectory() ? list(folder) : null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'run the command again: the lock is gone';
    return `look into ${folder} by hand and do not delete it yet: it could not be read (${err instanceof Error ? err.message : String(err)}) and may hold the only copy of the earlier report`;
  }
  // Someone else's file or folder that happens to have this name, an input perhaps.
  if (left === null || !left.every((name) => /^\d+-.+\.(new|old|none)$/.test(name))) return `look into ${folder} by hand: it is not, or not only, what this command leaves behind. Move it away or choose another output folder`;
  const ending = (end: string): string[] => left.filter((name) => name.endsWith(end)).map((name) => name.slice(0, -end.length));
  const plain = (name: string): string => name.replace(/^\d+-/, '');
  const fresh = ending('.new');
  const back = ending('.old').map((name) => `move ${name}.old out of ${LOCK_NAME} to ${plain(name)}`);
  const extra = ending('.none').filter((name) => !fresh.includes(name) && exists(join(dir, plain(name)))).map((name) => `delete ${plain(name)}`);
  if (fresh.length === 0 || back.length + extra.length === 0) return `delete ${folder}; the report next to it is not affected`;
  return `the report was only partly written: in ${dir}, ${[...back, ...extra].join(', ')}, then delete ${LOCK_NAME}`;
}

function lockedError(dir: string): Error {
  return new Error(`another run is writing to ${dir}, or was stopped while doing so. If no other run is active, ${recovery(dir)}`);
}

function checkTargets(dir: string, names: readonly string[]): void {
  if (statSync(dir, { throwIfNoEntry: false })?.isDirectory() === false) throw new RangeError(`${dir} exists and is not a directory`);
  for (const name of names) {
    const path = join(dir, name);
    if (statSync(path, { throwIfNoEntry: false })?.isFile() === false) throw new RangeError(`${path} exists and is not a file`);
  }
}

/** Throws when `names` could not be written to `dir`. For use before a long run; it reserves nothing. */
export function checkPublishable(dir: string, names: readonly string[], waitMs = LOCK_WAIT_MS): void {
  checkTargets(dir, names);
  if (!waitUntil(() => !exists(join(dir, LOCK_NAME)), waitMs)) throw lockedError(dir);
}

function lock(dir: string, waitMs: number): void {
  let refusal: unknown;
  const taken = waitUntil(() => {
    try {
      mkdirSync(join(dir, LOCK_NAME));
      return true;
    } catch (err) {
      refusal = err;
      // Windows answers EPERM or EACCES for a moment while another process is deleting the folder.
      if (['EEXIST', 'EPERM', 'EACCES'].includes((err as NodeJS.ErrnoException).code ?? '')) return false;
      throw err;
    }
  }, waitMs);
  if (!taken) throw (refusal as NodeJS.ErrnoException).code === 'EEXIST' ? lockedError(dir) : refusal;
}

/**
 * Write all files or none, one writer at a time. Names are plain file names. Throws only if the files of the earlier run are back in place, or if
 * the message says that they are not. Returns null, or a remark when the new files are in place but the lock folder
 * could not be removed. Not covered: a process killed while files move, and a reader that opens them at that moment.
 */
export function publishTogether(dir: string, files: Readonly<Record<string, string>>, options: PublishOptions = {}): string | null {
  const { waitMs = LOCK_WAIT_MS, rename = renameSync, remove = (folder) => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }) } = options;
  const names = Object.keys(files);
  checkTargets(dir, names);
  mkdirSync(dir, { recursive: true });
  lock(dir, waitMs);
  const folder = join(dir, LOCK_NAME);
  const release = (): string | null => {
    try {
      remove(folder);
      return null;
    } catch (err) {
      return `${folder} could not be removed and blocks later runs until it is deleted: ${err instanceof Error ? err.message : String(err)}`;
    }
  };

  const undo: Array<() => void> = [];
  try {
    checkTargets(dir, names);
    const moves = names.map((name, i) => {
      const inside = join(folder, `${i}-${name}`);
      return { target: join(dir, name), fresh: `${inside}.new`, old: `${inside}.old`, none: `${inside}.none`, text: files[name]! };
    });
    for (const m of moves) {
      writeFileSync(m.fresh, m.text, 'utf8');
      if (!exists(m.target)) writeFileSync(m.none, '');
    }
    for (const { target, fresh, old } of moves) {
      if (exists(target)) {
        rename(target, old);
        undo.push(() => rename(old, target));
      }
      rename(fresh, target);
      undo.push(() => rename(target, fresh));
    }
  } catch (err) {
    const failed = undo.reverse().filter((step) => {
      try {
        step();
        return false;
      } catch {
        return true;
      }
    });
    const reason = err instanceof Error ? err.message : String(err);
    if (failed.length > 0) throw new Error(`${reason}; the earlier report could not be put back. If no other run is active, ${recovery(dir)}`);
    const remark = release();
    throw remark === null ? err : new Error(`${reason}; ${remark}`);
  }
  return release();
}

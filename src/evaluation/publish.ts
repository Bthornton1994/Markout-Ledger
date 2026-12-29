/** Writing a report of several files, so that a failure leaves the files of an earlier run as they were. */
import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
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
  inputs?: readonly string[];
  /** File operations, replaceable to test failures. */
  rename?: (from: string, to: string) => void;
  remove?: (folder: string) => void;
}

interface FileId { dev: bigint; ino: bigint }
interface Slot { name: string; fresh: string; old: string; none: string }

function slots(names: readonly string[]): Slot[] {
  return names.map((name, i) => {
    const key = `${i}-${name}`;
    return { name, fresh: `${key}.new`, old: `${key}.old`, none: `${key}.none` };
  });
}

function manualMessage(folder: string): string {
  return `look into ${folder} by hand: it is not, or not only, what this command leaves behind. Move it away or choose another output folder`;
}

function unreadableMessage(folder: string, err: unknown): string {
  return `look into ${folder} by hand and do not delete it yet: it could not be read (${err instanceof Error ? err.message : String(err)}) and may hold the only copy of the earlier report`;
}

function sameFile(a: FileId, b: FileId): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function matchesAnyInput(id: FileId, inputs: readonly string[]): string | null {
  for (const input of inputs) {
    const source = statSync(input, { throwIfNoEntry: false, bigint: true });
    if (source && sameFile(source, id)) return input;
  }
  return null;
}

function waitUntil(done: () => boolean, waitMs: number): boolean {
  const deadline = performance.now() + waitMs;
  while (!done()) {
    if (performance.now() >= deadline) return false;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  return true;
}

function idOf(path: string): FileId {
  const s = lstatSync(path, { bigint: true });
  return { dev: s.dev, ino: s.ino };
}

function ensureAbsent(path: string, allowOccupied = false): void {
  if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) {
    const message = `${path} already exists`;
    throw allowOccupied ? new Error(message) : new ConflictError(message);
  }
}

class ConflictError extends Error {}

function verifyRegularFile(path: string, expected: FileId): void {
  const current = lstatSync(path, { throwIfNoEntry: false, bigint: true });
  if (current === undefined || current.isSymbolicLink() || !current.isFile() || !sameFile(current, expected)) {
    throw new ConflictError(`${path} is no longer the file expected by this run`);
  }
}

/** Throws when writing `names` to `dir` would replace one of `inputs`, under whatever name or link it was given. */
export function checkNotInputs(dir: string, names: readonly string[], inputs: readonly string[]): void {
  if (inputs.length === 0) return;
  for (const name of names) {
    const target = statSync(join(dir, name), { throwIfNoEntry: false, bigint: true });
    const matched = target ? matchesAnyInput(target, inputs) : null;
    if (matched !== null) throw new RangeError(`the report would replace the input file ${matched}; choose another output folder`);
  }
}

/**
 * What to do with a lock folder that was left behind. The last `.new` file leaves it only when all are in place, so
 * without one the report outside is complete, and an old file still in there must not be put back. With one, files
 * that existed before are in there as `.old` once moved, and those that did not are marked `.none` beforehand.
 */
export function recovery(dir: string, list: (folder: string) => string[] = readdirSync, expected?: readonly string[], inputs: readonly string[] = []): string {
  const folder = join(dir, LOCK_NAME);
  try {
    const info = lstatSync(folder);
    if (info.isSymbolicLink() || !info.isDirectory()) return manualMessage(folder);
    const left = list(folder);
    if (left.length === 0) return `delete ${folder}; the report next to it is not affected`;
    // Without expected names, a nonempty lock cannot be distinguished from someone else's files.
    if (expected === undefined) return manualMessage(folder);

    const known = slots(expected);
    const allowed = new Set(known.flatMap((s) => [s.fresh, s.old, s.none]));
    const noneNames = new Set(known.map((s) => s.none));
    for (const entry of left) {
      if (!allowed.has(entry)) return manualMessage(folder);
      const entryStat = lstatSync(join(folder, entry), { bigint: true });
      if (entryStat.isSymbolicLink() || !entryStat.isFile() || entryStat.nlink > 1n) return manualMessage(folder);
      if (inputs.length > 0 && matchesAnyInput(entryStat, inputs) !== null) return manualMessage(folder);
      if (noneNames.has(entry) && entryStat.size !== 0n) return manualMessage(folder);
    }

    const present = new Set(left);
    const anyNew = known.some((s) => present.has(s.fresh));
    const back: string[] = [];
    const extra: string[] = [];
    for (const s of known) {
      const hasNew = present.has(s.fresh);
      const hasOld = present.has(s.old);
      const hasNone = present.has(s.none);
      if (!hasNew && !hasOld && !hasNone) continue;
      if (hasOld && hasNone) return manualMessage(folder);
      const targetStat = lstatSync(join(dir, s.name), { throwIfNoEntry: false, bigint: true });
      if (targetStat !== undefined && (targetStat.isSymbolicLink() || !targetStat.isFile())) return manualMessage(folder);
      if (targetStat !== undefined && inputs.length > 0 && matchesAnyInput(targetStat, inputs) !== null) return manualMessage(folder);
      if ((hasOld || hasNone) && hasNew && targetStat !== undefined) return manualMessage(folder);
      if (hasOld && !hasNew && targetStat === undefined) return manualMessage(folder);
      if (anyNew) {
        if (hasOld) back.push(`move ${s.old} out of ${LOCK_NAME} to ${s.name}`);
        if (hasNone && !hasNew && targetStat !== undefined) extra.push(`delete ${s.name}`);
      }
    }
    if (!anyNew || back.length + extra.length === 0) return `delete ${folder}; the report next to it is not affected`;
    return `the report was only partly written: in ${dir}, ${[...back, ...extra].join(', ')}, then delete ${LOCK_NAME}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' && lstatSync(folder, { throwIfNoEntry: false }) === undefined) {
      return 'run the command again: the lock is gone';
    }
    return unreadableMessage(folder, err);
  }
}

function lockedError(dir: string, names: readonly string[], inputs: readonly string[] = []): Error {
  return new Error(`another run is writing to ${dir}, or was stopped while doing so. If no other run is active, ${recovery(dir, readdirSync, names, inputs)}`);
}

function checkTargets(dir: string, names: readonly string[]): void {
  if (statSync(dir, { throwIfNoEntry: false })?.isDirectory() === false) throw new RangeError(`${dir} exists and is not a directory`);
  for (const name of names) {
    const path = join(dir, name);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info !== undefined && (info.isSymbolicLink() || !info.isFile())) throw new RangeError(`${path} exists and is not a file`);
  }
}

/** Throws when `names` could not be written to `dir`. For use before a long run; it reserves nothing. */
export function checkPublishable(dir: string, names: readonly string[], waitMs = LOCK_WAIT_MS, inputs: readonly string[] = []): void {
  checkTargets(dir, names);
  if (!waitUntil(() => lstatSync(join(dir, LOCK_NAME), { throwIfNoEntry: false }) === undefined, waitMs)) throw lockedError(dir, names, inputs);
}

function lock(dir: string, names: readonly string[], waitMs: number, inputs: readonly string[]): void {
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
  if (!taken) throw (refusal as NodeJS.ErrnoException).code === 'EEXIST' ? lockedError(dir, names, inputs) : refusal;
}

/**
 * Write all files or none, one writer at a time. Names are plain file names. Throws only if the files of the earlier run are back in place, or if
 * the message says that they are not. Returns null, or a remark when the new files are in place but the lock folder
 * could not be removed. Not covered: a process killed while files move, and a reader that opens them at that moment.
 */
export function publishTogether(dir: string, files: Readonly<Record<string, string>>, options: PublishOptions = {}): string | null {
  const { waitMs = LOCK_WAIT_MS, inputs = [], rename = renameSync, remove } = options;
  const names = Object.keys(files);
  checkTargets(dir, names);
  mkdirSync(dir, { recursive: true });
  lock(dir, names, waitMs, inputs);
  const folder = join(dir, LOCK_NAME);
  const owned = new Map<string, FileId>();
  const cleanupError = (err: unknown): string => {
    const reason = err instanceof Error ? err.message : String(err);
    return `${folder} could not be removed and blocks later runs: ${reason}. Look into ${folder} by hand before moving or deleting anything`;
  };
  const release = (): string | null => {
    try {
      if (remove !== undefined) {
        remove(folder);
        return null;
      }
      for (const [file, id] of owned) {
        const current = lstatSync(file, { throwIfNoEntry: false, bigint: true });
        if (current === undefined) continue;
        if (current.isSymbolicLink() || !current.isFile() || !sameFile(current, id)) {
          return cleanupError(new Error(`${file} is no longer the file created by this run`));
        }
        unlinkSync(file);
      }
      rmdirSync(folder, { maxRetries: 5 });
      return null;
    } catch (err) {
      return cleanupError(err);
    }
  };
  const move = (from: string, to: string, expected: FileId, allowOccupied = false): void => {
    verifyRegularFile(from, expected);
    ensureAbsent(to, allowOccupied);
    rename(from, to);
    // Every move crosses the lock folder boundary.
    if (!owned.delete(from)) owned.set(to, expected);
  };

  const undo: Array<() => void> = [];
  try {
    checkTargets(dir, names);
    checkNotInputs(dir, names, inputs);
    const moves = slots(names).map((s) => {
      const target = join(dir, s.name);
      const targetStat = lstatSync(target, { throwIfNoEntry: false, bigint: true });
      const targetId: FileId | null = targetStat === undefined ? null : { dev: targetStat.dev, ino: targetStat.ino };
      return {
        target,
        targetId,
        fresh: join(folder, s.fresh),
        freshId: null as FileId | null,
        old: join(folder, s.old),
        none: join(folder, s.none),
        text: files[s.name]!,
      };
    });
    for (const m of moves) {
      writeFileSync(m.fresh, m.text, { encoding: 'utf8', flag: 'wx' });
      m.freshId = idOf(m.fresh);
      owned.set(m.fresh, m.freshId);
      if (m.targetId === null) {
        writeFileSync(m.none, '', { flag: 'wx' });
        owned.set(m.none, idOf(m.none));
      }
    }
    for (const m of moves) {
      if (m.targetId !== null) {
        const origId = m.targetId;
        move(m.target, m.old, origId);
        undo.push(() => move(m.old, m.target, origId, true));
      }
      const newId = m.freshId!;
      move(m.fresh, m.target, newId);
      undo.push(() => move(m.target, m.fresh, newId));
    }
  } catch (err) {
    let conflict = err instanceof ConflictError;
    const failed = undo.reverse().filter((step) => {
      try {
        step();
        return false;
      } catch (undoErr) {
        if (undoErr instanceof ConflictError) conflict = true;
        return true;
      }
    });
    const reason = err instanceof Error ? err.message : String(err);
    if (failed.length > 0) {
      const next = conflict
        ? `Look into ${folder} by hand before moving or deleting anything`
        : `If no other run is active, ${recovery(dir, readdirSync, names, inputs)}`;
      throw new Error(`${reason}; the earlier report could not be put back. ${next}`);
    }
    const remark = release();
    throw remark === null ? err : new Error(`${reason}; ${remark}`);
  }
  return release();
}

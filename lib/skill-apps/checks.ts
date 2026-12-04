/**
 * The host's last word on each app document: whether it loads, what `check` found, and which files
 * that check read. `<app> check` and the write guard both go through here, so a check either one
 * started is the one the other picks up, and "1 new problem, 1 fixed" compares with whichever ran
 * last. Kept in memory for the session: after a reload the first check has nothing to compare with
 * and lists what it finds.
 */

import type { EngineRunner } from './engines';
import type { ProjectApp } from './registry';
import { readCheck, readErrors, type CheckReply, type DocumentError, type Finding } from './replies';

export const VALIDATE_LIMIT_MS = 5_000;
export const CHECK_LIMIT_MS = 60_000;

export interface DocState {
  /** The text this is the state of. */
  text: string;
  /** Why it does not load; empty when it does. */
  errors: DocumentError[];
  /**
   * The last finished check of the document, or null. Of this text when it loads; when it does not,
   * of the last text that did, which is what the next check is compared with.
   */
  check: CheckReply | null;
  /** The files that check read, besides the document. */
  reads: string[];
}

const states = new Map<string, DocState>();
const running = new Map<string, { text: string; result: Promise<Checked> }>();
const key = (projectId: string, path: string) => `${projectId}\u0000${path}`;

export function lastState(projectId: string, path: string): DocState | undefined {
  return states.get(key(projectId, path));
}

/** Every recorded document of a project, path → state. */
export function statesOf(projectId: string): Map<string, DocState> {
  const prefix = `${projectId}\u0000`;
  const out = new Map<string, DocState>();
  for (const [k, state] of states) if (k.startsWith(prefix)) out.set(k.slice(prefix.length), state);
  return out;
}

export function forgetStates(projectId?: string): void {
  for (const k of [...states.keys()]) if (!projectId || k.startsWith(`${projectId}\u0000`)) states.delete(k);
}

export type Validated = { ok: true; errors: DocumentError[] } | { ok: false; error: string; unavailable?: boolean };
/** `unavailable`: not checked at all, for want of a tab to run the engine in; the error says so. */
export type Checked = { ok: true; reply: CheckReply; reads: string[] } | { ok: false; error: string; stopped?: boolean; unavailable?: boolean };

/** Whether `text` loads as the document at `path`, and why not. */
export async function validateText(engine: EngineRunner, projectId: string, app: ProjectApp, path: string, text: string): Promise<Validated> {
  const known = lastState(projectId, path);
  if (known && known.text === text) return { ok: true, errors: known.errors };
  const outcome = await engine(app, { fn: 'validate', args: [{ path, text }], limitMs: VALIDATE_LIMIT_MS });
  if (!outcome.ok && outcome.unavailable) return { ok: false, error: outcome.error, unavailable: true };
  if (!outcome.ok) return { ok: false, error: outcome.stopped ? `validate ${outcome.error}` : `the engine failed: ${outcome.error}` };
  const errors = readErrors(outcome.value);
  if (typeof errors === 'string') return { ok: false, error: `the engine's ${errors}` };
  if (errors.length > 0) states.set(key(projectId, path), { text, errors, check: known?.check ?? null, reads: known?.reads ?? [] });
  return { ok: true, errors };
}

/**
 * The check of `text` that is running now, or null. Only a text that loads is checked, so joining
 * it needs no validate first, which would wait in the engine's queue behind the check itself.
 */
export function runningCheck(projectId: string, path: string, text: string): Promise<Checked> | null {
  const current = running.get(key(projectId, path));
  return current && current.text === text ? current.result : null;
}

/**
 * The check of `text`, which loads. A check of the same text already running is joined rather than
 * started again: the write guard stops waiting after a few seconds, and `<app> check` picks it up.
 */
export function checkText(
  engine: EngineRunner,
  projectId: string,
  app: ProjectApp,
  path: string,
  text: string,
  onProgress?: (line: string) => void,
): Promise<Checked> {
  const k = key(projectId, path);
  const current = running.get(k);
  if (current && current.text === text) return current.result;
  const result = (async (): Promise<Checked> => {
    const outcome = await engine(app, { fn: 'check', args: [{ path, text }], limitMs: CHECK_LIMIT_MS, onProgress });
    if (!outcome.ok) return { ok: false, error: outcome.error, stopped: outcome.stopped, unavailable: outcome.unavailable };
    const reply = readCheck(outcome.value);
    if (typeof reply === 'string') return { ok: false, error: `the engine's ${reply}` };
    const reads = outcome.reads.filter((p) => p !== path);
    states.set(k, { text, errors: [], check: reply, reads });
    return { ok: true, reply, reads };
  })();
  running.set(k, { text, result });
  void result.finally(() => {
    if (running.get(k)?.result === result) running.delete(k);
  });
  return result;
}

/** How long a reply waits for a check it adds a line about. The check goes on for `<app> check` to pick up. */
export const CHECK_WAIT_MS = 5_000;

/** The check of `text`, or null when it takes longer than the wait. */
export async function checkWithin(engine: EngineRunner, projectId: string, app: ProjectApp, path: string, text: string): Promise<Checked | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), CHECK_WAIT_MS); });
  try {
    return await Promise.race([checkText(engine, projectId, app, path, text), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A finding's identity across checks: the same thing wrong with the same element, whatever the numbers now say. */
const identity = (f: Finding) => `${f.level}\u0000${f.id}\u0000${f.code ?? f.text}`;

export interface Change {
  added: Finding[];
  fixed: Finding[];
  remaining: Finding[];
}

/** What changed between two checks of a document. */
export function compareFindings(before: Finding[], after: Finding[]): Change {
  const then = new Set(before.map(identity));
  const now = new Set(after.map(identity));
  return {
    added: after.filter((f) => !then.has(identity(f))),
    fixed: before.filter((f) => !now.has(identity(f))),
    remaining: after.filter((f) => then.has(identity(f))),
  };
}

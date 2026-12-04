/**
 * Check on write: what an agent's command did to the project's app documents.
 *
 * Before a command that writes, the guard keeps the text of every document an app owns, and of the
 * files their last checks read. After it, each document that changed is validated. One that loaded
 * before and would not load now is put back, and the reply says so first; a new one, or one that
 * did not load before either, stays written and its errors are listed. A document that loads is
 * checked for a few seconds and the result is put under the reply as a change from the last check.
 * A file a check read being written runs that check again.
 *
 * Only the agent's own commands are guarded: the code editor, sync and import write what they write.
 * Engines run in a tab. A server run or an MCP client has its engine calls run by an open tab of the
 * account (`./engines.ts`); with none, a write stands and its note says it was not checked.
 */

import type { VirtualFileSystem } from '@/lib/vfs';
import { asText } from '@/lib/vfs/as-text';
import { logger } from '@/lib/utils';
import { listProjectApps, owns, type ProjectApp } from './registry';
import { checkWithin, lastState, statesOf, validateText, type Checked, type DocState } from './checks';
import { engineRunner, untilUnavailable, type EngineRunner, type RunEngineInBrowser } from './engines';
import { changeReport, errorLines, MAX_WRITE_LINES } from './report';

/** One run's dealings with app documents, kept by the orchestrator for the length of the run. */
export interface AppRun {
  /** Documents the run wrote. */
  written: Set<string>;
  /** Whether the reminder at the end has been given. It is given once. */
  reminded: boolean;
}

export const newAppRun = (): AppRun => ({ written: new Set(), reminded: false });

export interface AppWriteNotes {
  /** Goes before the command's reply: a refused write. Starts with "Error:", so the call reads as failed. */
  lead: string;
  /** Goes after it: documents written, and checks run again. */
  tail: string;
}

export interface AppWriteGuard {
  finish(): Promise<AppWriteNotes>;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

async function readText(vfs: VirtualFileSystem, projectId: string, path: string): Promise<string | null> {
  try {
    return asText((await vfs.readFile(projectId, path)).content);
  } catch {
    return null;
  }
}

const appOf = (apps: ProjectApp[], path: string) => apps.find((a) => owns(a, path)) ?? null;

/** A check's result under a write. `heading` names a document checked again for a file it reads. */
function checkedNote(app: ProjectApp, path: string, checked: Checked | null, before: ReturnType<typeof lastState>, heading?: string): string {
  const command = `${app.manifest.command} check ${path}`;
  const start = heading ? `${heading}: ` : `${path}: written; `;
  if (checked === null) return `${start}check still running, see \`${command}\``;
  if (!checked.ok && checked.unavailable) return `${start}not checked: ${checked.error}`;
  if (!checked.ok) return `${start}check ${checked.stopped ? checked.error : `failed: ${checked.error}`}`;
  return changeReport(app, path, before?.check ?? null, checked.reply, heading);
}

interface Written {
  refused?: string;
  note?: string;
}

async function documentWritten(
  vfs: VirtualFileSystem,
  engine: EngineRunner,
  projectId: string,
  app: ProjectApp,
  path: string,
  before: string | null,
  text: string,
  run?: AppRun,
  /** The document's last check as it stood when the command began, if it was of `before`. */
  last?: DocState,
): Promise<Written> {
  const then = before === null ? null : await validateText(engine, projectId, app, path, before);
  const now = await validateText(engine, projectId, app, path, text);
  if (!now.ok) return { note: `${path}: written; not checked: ${now.error}` };

  if (now.errors.length > 0) {
    const loadedBefore = before !== null && then?.ok === true && then.errors.length === 0;
    if (loadedBefore) {
      await vfs.updateFile(projectId, path, before);
      return { refused: [`Not written: ${path} would no longer load. The file is as it was.`, ...errorLines(text, now.errors, MAX_WRITE_LINES)].join('\n') };
    }
    run?.written.add(path);
    const errorsBefore = then?.ok && then.errors.length > 0 ? `, ${then.errors.length} before` : '';
    return { note: [`${path}: written; does not load yet (${plural(now.errors.length, 'error')}${errorsBefore})`, ...errorLines(text, now.errors, MAX_WRITE_LINES)].join('\n') };
  }

  run?.written.add(path);
  return { note: checkedNote(app, path, await checkWithin(engine, projectId, app, path, text), last) };
}

/**
 * `checkedBefore` is the record of each document's last check as it stood when the command began.
 * A check run inside the command line (`ss … && modeller check`) replaces the record, and compared
 * with that the write would read as "no change" though it made the change.
 */
async function finish(vfs: VirtualFileSystem, engine: EngineRunner, projectId: string, before: Map<string, string | null>, checkedBefore: Map<string, DocState>, run?: AppRun): Promise<AppWriteNotes> {
  const { apps } = await listProjectApps(vfs, projectId);
  const paths = await vfs.listFilePaths(projectId);
  const present = new Set(paths);
  const now = new Map<string, string | null>();
  for (const path of new Set([...before.keys(), ...paths.filter((p) => appOf(apps, p))])) {
    now.set(path, present.has(path) ? await readText(vfs, projectId, path) : null);
  }
  const changed = [...now.keys()].filter((path) => now.get(path) !== (before.get(path) ?? null)).sort();
  if (changed.length === 0) return { lead: '', tail: '' };

  const refusals: string[] = [];
  const notes: string[] = [];
  for (const path of changed) {
    const app = appOf(apps, path);
    const text = now.get(path);
    if (!app || text == null) continue;
    const was = before.get(path) ?? null;
    const last = checkedBefore.get(path);
    const written = await documentWritten(vfs, engine, projectId, app, path, was, text, run, last && last.text === was ? last : undefined);
    if (written.refused) refusals.push(written.refused);
    if (written.note) notes.push(written.note);
  }

  // A file a document's last check read was written: that check is out of date.
  const touched = new Set(changed);
  for (const [path, state] of checkedBefore) {
    const dependency = state.reads.find((p) => touched.has(p));
    if (!dependency || touched.has(path) || state.errors.length > 0) continue;
    const app = appOf(apps, path);
    const text = await readText(vfs, projectId, path);
    if (!app || text === null || text !== state.text) continue;
    const checked = await checkWithin(engine, projectId, app, path, text);
    notes.push(checkedNote(app, path, checked, state, `${path} (it reads ${dependency})`));
  }

  return { lead: refusals.length ? `Error: ${refusals.join('\n\n')}` : '', tail: notes.join('\n\n') };
}

/**
 * Reads the app documents before a command that writes. Null where there is nothing to guard: no
 * apps in the project, or no way to reach a tab for the engines to run in. `inBrowser` reaches one
 * from a server run or an MCP call.
 */
export async function beginAppWriteGuard(
  vfs: VirtualFileSystem,
  projectId: string,
  opts: { run?: AppRun; inBrowser?: RunEngineInBrowser },
): Promise<AppWriteGuard | null> {
  const engine = engineRunner(vfs, projectId, opts.inBrowser);
  if (!engine) return null;
  let before: Map<string, string | null>;
  let checkedBefore: Map<string, DocState>;
  try {
    const { apps } = await listProjectApps(vfs, projectId);
    if (apps.length === 0) return null;
    const watched = new Set<string>();
    for (const path of await vfs.listFilePaths(projectId)) if (appOf(apps, path)) watched.add(path);
    checkedBefore = statesOf(projectId);
    for (const state of checkedBefore.values()) for (const path of state.reads) watched.add(path);
    before = new Map();
    for (const path of watched) before.set(path, await readText(vfs, projectId, path));
  } catch (error) {
    logger.warn('[AppWriteGuard] Could not read the documents before the command; it goes unchecked', error);
    return null;
  }
  return {
    async finish() {
      try {
        return await finish(vfs, untilUnavailable(engine), projectId, before, checkedBefore, opts.run);
      } catch (error) {
        // A guard that fails must not take the command's own reply with it.
        logger.warn('[AppWriteGuard] Could not check what the command wrote', error);
        return { lead: '', tail: '' };
      }
    },
  };
}

/**
 * When the agent reports its task complete: the documents it wrote that do not load or still have
 * problems, once per run. Null when there is nothing to say.
 */
export async function appDocumentsAtEnd(vfs: VirtualFileSystem, projectId: string, run: AppRun, inBrowser?: RunEngineInBrowser): Promise<string | null> {
  const runner = engineRunner(vfs, projectId, inBrowser);
  if (run.reminded || run.written.size === 0 || !runner) return null;
  const engine = untilUnavailable(runner);
  const { apps } = await listProjectApps(vfs, projectId);
  const lines: string[] = [];
  for (const path of [...run.written].sort()) {
    const app = appOf(apps, path);
    const text = app && (await readText(vfs, projectId, path));
    if (!app || text == null) continue;
    const command = `${app.manifest.command} check ${path}`;
    const validated = await validateText(engine, projectId, app, path, text);
    if (!validated.ok) continue;
    if (validated.errors.length > 0) {
      lines.push(`- ${path} does not load (${plural(validated.errors.length, 'error')}): ${command}`);
      continue;
    }
    const state = lastState(projectId, path);
    let reply = state && state.text === text && state.errors.length === 0 ? state.check : null;
    if (!reply) {
      const checked = await checkWithin(engine, projectId, app, path, text);
      reply = checked?.ok ? checked.reply : null;
    }
    const problems = reply?.findings.filter((f) => f.level === 'problem').length ?? 0;
    if (problems > 0) lines.push(`- ${path}: ${plural(problems, 'problem')}: ${command}`);
  }
  if (lines.length === 0) return null;
  run.reminded = true;
  const count = lines.length === 1 ? 'A document written in this task is' : `${lines.length} documents written in this task are`;
  return [`Before finishing: ${count} not right yet.`, ...lines, 'Fix them, or report complete again with why they stay as they are in --remaining.'].join('\n');
}

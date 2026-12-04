/**
 * An app's screen, opened in this tab on one document.
 *
 * Builds the screen from the skill's folder (`./screen.ts`), runs it in its frames
 * (`lib/sandbox/screen-sandbox.ts`), answers its `ctx` calls as the engine's are answered
 * (`./context.ts`), and tells it when a file it has read changes, so it redraws without reloading:
 * the person keeps their view while the agent writes. A change to the skill's own files starts the
 * screen again, which is how a screen being written shows its latest version.
 *
 * The screen may also write its document (`ctx.write`): the person's edits are saved as they are
 * made. Each write is checked here first: the app owns the file, the file is the version the screen
 * based the edit on, no agent run is working on the project, and the document still loads. The
 * first write of a burst records one checkpoint; after that the screen's own undo and redo (kept
 * here, per document) cover the edits. A change from anyone else clears that history, since an
 * edit cannot be undone across someone else's. Each write's label goes to the agent with the
 * person's next message (`./person-edits.ts`). `ctx.export` runs one of the app's file-making verbs
 * and hands the person the file as a download.
 */

import type { VirtualFileSystem } from '@/lib/vfs';
import { asText } from '@/lib/vfs/as-text';
import { normalizePath } from '@/lib/vfs/shell/paths';
import { ScreenSandbox, type ScreenTheme } from '@/lib/sandbox/screen-sandbox';
import { validateText } from './checks';
import { answerContext, folderFiles, versionOf } from './context';
import { engineRunner } from './engines';
import { notePersonEdit } from './person-edits';
import { owns, type ProjectApp } from './registry';
import { readVerb } from './replies';
import { buildScreen } from './screen';
import { clearAppSelection, setAppSelection } from './selection';

/** Changes are gathered for this long before the screen is told, so one command's writes arrive together. */
const SETTLE_MS = 60;
/** The largest document a screen may write. */
export const MAX_SCREEN_WRITE = 2 * 1024 * 1024;
/** Edits an undo list keeps per document. */
const MAX_UNDO = 100;
const EXPORT_LIMIT_S = 60;

/** File name extensions for what an export verb makes. */
const EXTENSIONS: Record<string, string> = {
  'model/gltf-binary': 'glb', 'model/stl': 'stl', 'model/gltf+json': 'gltf', 'model/obj': 'obj',
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/svg+xml': 'svg', 'image/webp': 'webp',
  'audio/wav': 'wav', 'audio/mpeg': 'mp3', 'audio/midi': 'mid', 'video/mp4': 'mp4', 'video/webm': 'webm',
  'application/pdf': 'pdf', 'text/csv': 'csv', 'application/json': 'json',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
};

/** The most options a screen passes to a verb, and the longest text value. */
const MOST_OPTIONS = 8;
const OPTION_CHARS = 64;

/** A screen's options for a verb, as the command line would give them: `--view top` is `{ view: 'top' }`. Anything else is dropped. */
function verbOptions(given: unknown): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (!given || typeof given !== 'object' || Array.isArray(given)) return out;
  for (const [key, value] of Object.entries(given).slice(0, MOST_OPTIONS)) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(key) || key === 'out') continue;
    if (typeof value === 'string' && value.length <= OPTION_CHARS) out[key] = value;
    else if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean') out[key] = value;
  }
  return out;
}

/** Whether the last edit reached the file. */
export type SaveState = { state: 'saved' | 'saving' } | { state: 'failed'; error: string };

/** What undo and redo would do now, by the edits' labels. */
export interface History {
  undo: string | null;
  redo: string | null;
  /** The history was just cleared because someone else changed the file. */
  cleared?: boolean;
}

interface Edit { before: string; after: string; label: string }

export type ScreenState =
  | { status: 'loading' }
  | { status: 'ready' }
  /** The screen could not be shown; `error` says why, in the words the skill's author needs. */
  | { status: 'failed'; error: string };

export interface ScreenOptions {
  vfs: VirtualFileSystem;
  projectId: string;
  app: ProjectApp;
  /** The document to show. */
  document: string;
  container: HTMLElement;
  theme: ScreenTheme;
  /** The frame's accessible name. */
  title: string;
  onState: (state: ScreenState) => void;
  /** An error the screen's own code did not catch, after it loaded. */
  onError?: (error: string) => void;
  /** An agent run is working on the project when the screen opens. */
  busy?: boolean;
  /** The screen wrote, or failed to write, its document. */
  onSave?: (state: SaveState) => void;
  /** What undo and redo would do changed. */
  onHistory?: (history: History) => void;
  /** Hands the person a file the screen exported. Default: a download in this page. */
  download?: (name: string, bytes: Uint8Array, type: string) => void;
}

export interface OpenScreen {
  /** Shows another of the app's documents in the same screen. */
  setDocument: (path: string) => void;
  setTheme: (theme: ScreenTheme) => void;
  /** An agent run started or ended: the screen hides its controls and its writes are refused. */
  setBusy: (busy: boolean) => void;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
  close: () => void;
}

function downloadInPage(name: string, bytes: Uint8Array, type: string): void {
  const url = URL.createObjectURL(new Blob([bytes.slice().buffer], { type }));
  const a = window.document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  window.document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

const baseName = (path: string) => (path.split('/').pop() ?? 'export').replace(/\.[^.]+(\.[^.]+)?$/, '') || 'export';

export function openScreen(options: ScreenOptions): OpenScreen {
  const { vfs, projectId, app, container, onState } = options;
  let document = options.document;
  let theme = options.theme;
  let sandbox: ScreenSandbox | null = null;
  let closed = false;
  /** Project paths the screen has read, with the version it got (null: it asked and there was none). */
  const reads = new Map<string, number | null>();
  /** Paths a content event named since the last sweep. */
  const touched = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let restart = false;
  let generation = 0;
  let busy = options.busy === true;
  /** Undo and redo, per document. */
  const histories = new Map<string, { undo: Edit[]; redo: Edit[] }>();
  /** Versions this host wrote, per path, and whether the screen still has to be told (undo, redo). */
  const expected = new Map<string, { version: number; tell: boolean }>();
  /** A checkpoint has been recorded for the edits since the screen opened, the last run or the last outside change. */
  let burst = false;
  /** Writes go one at a time, in the order they came. */
  let queue: Promise<unknown> = Promise.resolve();
  const engine = engineRunner(vfs, projectId);
  const command = app.manifest.command;

  const historyOf = (path: string) => {
    let h = histories.get(path);
    if (!h) histories.set(path, (h = { undo: [], redo: [] }));
    return h;
  };
  const announce = (cleared = false) => {
    const h = histories.get(document);
    options.onHistory?.({ undo: h?.undo.at(-1)?.label ?? null, redo: h?.redo.at(-1)?.label ?? null, ...(cleared ? { cleared } : {}) });
  };

  /**
   * Writes `text` to `path` after every check. `base` is the version the screen's edit was made on;
   * an undo or redo checks the text instead (`was`). Throws with the reason a write is refused.
   */
  const write = async (path: string, text: string, how: { base?: number; was?: string; label: string; tell: boolean }): Promise<number> => {
    if (closed) throw new Error('the screen was closed');
    if (busy) throw new Error('an agent run is working on this project; edits can be made again when it ends');
    if (!owns(app, path)) throw new Error(`${path} is not a ${command} document; a screen writes only its own app's documents`);
    if (text.length > MAX_SCREEN_WRITE) throw new Error(`the document would be ${text.length} characters; a screen writes at most ${MAX_SCREEN_WRITE}`);
    let current;
    try {
      current = await vfs.readFile(projectId, path);
    } catch {
      throw new Error(`no file ${path}`);
    }
    const before = asText(current.content);
    if (how.base !== undefined && versionOf(current.updatedAt) !== how.base) throw new Error(`${path} changed since the screen read it; read it again and redo the edit`);
    if (how.was !== undefined && before !== how.was) throw new Error(`${path} changed since that edit`);
    if (before === text) return versionOf(current.updatedAt);
    if (!engine) throw new Error('this page cannot run the app');
    const validated = await validateText(engine, projectId, app, path, text);
    if (!validated.ok) throw new Error(validated.error);
    if (validated.errors.length > 0) {
      const e = validated.errors[0];
      throw new Error(`the edit would stop ${path} loading: line ${e.line}, ${e.text}`);
    }
    if (busy || closed) throw new Error(busy ? 'an agent run started; the edit was not saved' : 'the screen was closed');
    if (!burst) {
      burst = true;
      try {
        const { checkpointManager } = await import('@/lib/vfs/checkpoint');
        await checkpointManager.createCheckpoint(projectId, `Before your edits in ${command}`, { label: { key: 'beforeScreenEdits', values: { app: command } } });
      } catch {
        // The edit still goes in; the app's own undo covers it.
      }
    }
    await vfs.updateFile(projectId, path, text);
    const version = versionOf((await vfs.readFile(projectId, path)).updatedAt);
    expected.set(path, { version, tell: how.tell });
    reads.set(path, version);
    notePersonEdit(projectId, path, command, how.label);
    return version;
  };

  /** One write at a time; the save state follows the last one. */
  const queued = <T>(job: () => Promise<T>): Promise<T> => {
    const run = queue.then(job, job);
    queue = run.catch(() => undefined);
    return run;
  };

  const screenWrite = (args: unknown[]): Promise<{ version: number }> => queued(async () => {
    const path = normalizePath(typeof args[0] === 'string' ? args[0] : '') ?? '';
    const text = typeof args[1] === 'string' ? args[1] : null;
    const opts = (args[2] && typeof args[2] === 'object' ? args[2] : {}) as { base?: unknown; label?: unknown };
    if (!path || text === null) throw new Error('ctx.write(path, text, { base, label }): give the path and the whole new text');
    if (typeof opts.base !== 'number' || !Number.isFinite(opts.base)) throw new Error('ctx.write needs { base }: the version ctx.read gave, so an edit is not made over a change the screen has not seen');
    const label = typeof opts.label === 'string' ? opts.label.slice(0, 120) : '';
    options.onSave?.({ state: 'saving' });
    let before: string | null = null;
    try {
      before = asText((await vfs.readFile(projectId, path)).content);
    } catch { /* reported by write */ }
    try {
      const version = await write(path, text, { base: opts.base, label, tell: false });
      if (before !== null && before !== text) {
        const h = historyOf(path);
        h.undo.push({ before, after: text, label: label || 'edit' });
        if (h.undo.length > MAX_UNDO) h.undo.shift();
        h.redo = [];
        announce();
      }
      options.onSave?.({ state: 'saved' });
      return { version };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.onSave?.({ state: 'failed', error: message });
      throw new Error(message);
    }
  });

  const step = (which: 'undo' | 'redo') => queued(async () => {
    const h = histories.get(document);
    const edit = which === 'undo' ? h?.undo.at(-1) : h?.redo.at(-1);
    if (!h || !edit) return;
    options.onSave?.({ state: 'saving' });
    try {
      await write(document, which === 'undo' ? edit.before : edit.after, {
        was: which === 'undo' ? edit.after : edit.before,
        label: `${which === 'undo' ? 'undid' : 'redid'} ${edit.label}`,
        tell: true,
      });
      if (which === 'undo') h.redo.push(h.undo.pop()!);
      else h.undo.push(h.redo.pop()!);
      options.onSave?.({ state: 'saved' });
      announce();
    } catch (error) {
      options.onSave?.({ state: 'failed', error: error instanceof Error ? error.message : String(error) });
    }
  });

  const screenExport = async (args: unknown[]): Promise<{ name: string; bytes: number }> => {
    const o = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as { verb?: unknown; target?: unknown; type?: unknown; name?: unknown; options?: unknown };
    const verb = typeof o.verb === 'string' ? o.verb : '';
    const declared = app.manifest.verbs[verb];
    if (!declared?.out) {
      const makers = Object.entries(app.manifest.verbs).filter(([, v]) => v.out).map(([n]) => n);
      throw new Error(`ctx.export: \`${verb}\` is not one of ${command}'s verbs that make a file${makers.length ? ` (${makers.join(', ')})` : ''}`);
    }
    const type = typeof o.type === 'string' ? o.type : '';
    if (!EXTENSIONS[type]) throw new Error(`ctx.export: give the media type of the file, such as "model/gltf-binary"`);
    if (!engine) throw new Error('this page cannot run the app');
    let text: string;
    try {
      text = asText((await vfs.readFile(projectId, document)).content);
    } catch {
      throw new Error(`no file ${document}`);
    }
    const validated = await validateText(engine, projectId, app, document, text);
    if (!validated.ok) throw new Error(validated.error);
    if (validated.errors.length) throw new Error(`${document} does not load: line ${validated.errors[0].line}, ${validated.errors[0].text}`);
    const target = typeof o.target === 'string' && o.target ? o.target : null;
    const ran = await engine(app, { fn: 'verb', verb, args: [{ doc: { path: document, text }, target, options: verbOptions(o.options), type }], limitMs: (declared.limit ?? EXPORT_LIMIT_S) * 1000 });
    if (!ran.ok) throw new Error(ran.error);
    const reply = readVerb(ran.value, verb);
    if (typeof reply === 'string') throw new Error(`the engine's ${reply}`);
    if ('error' in reply) throw new Error(reply.error);
    const made = 'file' in reply ? reply.file : 'image' in reply ? { type: reply.type, bytes: reply.image } : null;
    if (!made) throw new Error(`${verb} printed text instead of making a file`);
    if (made.type !== type) throw new Error(`${verb} made ${made.type}, not ${type}`);
    // The extension is always the one the file's type has: a screen names the file, not what it is.
    const asked = typeof o.name === 'string' ? o.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim().slice(0, 120).replace(/\.[a-z0-9]+$/i, '') : '';
    const name = `${asked || baseName(document)}${target ? `-${target}` : ''}.${EXTENSIONS[type]}`;
    (options.download ?? downloadInPage)(name, made.bytes, made.type);
    return { name, bytes: made.bytes.byteLength };
  };

  const start = async () => {
    const mine = ++generation;
    sandbox?.destroy();
    sandbox = null;
    reads.clear();
    onState({ status: 'loading' });
    let files;
    try {
      files = await folderFiles(vfs, projectId, app.folder);
    } catch (error) {
      if (!closed && mine === generation) onState({ status: 'failed', error: error instanceof Error ? error.message : String(error) });
      return;
    }
    const built = await buildScreen(files, app.manifest);
    if (closed || mine !== generation) return;
    if (!built.ok) {
      onState({ status: 'failed', error: built.error });
      return;
    }
    sandbox = new ScreenSandbox(
      container,
      { page: built.screen.page, plan: built.screen.plan, entry: built.screen.entry, document, theme, title: options.title, busy },
      {
        onContext: (op, args) => {
          if (op === 'write') return screenWrite(args);
          if (op === 'export') return screenExport(args);
          return answerContext(vfs, projectId, app.folder, files, op, args, (path, version) => reads.set(path, version));
        },
        onKey: (name) => {
          if (!closed && mine === generation) void step(name);
        },
        onLoaded: (outcome) => {
          if (closed || mine !== generation) return;
          onState(outcome.ok ? { status: 'ready' } : { status: 'failed', error: outcome.error });
        },
        onSelect: (ids) => {
          if (!closed && mine === generation) setAppSelection(projectId, document, ids, { command: app.manifest.command, show: !!app.manifest.verbs.show });
        },
        onError: (error) => {
          if (!closed && mine === generation) options.onError?.(error);
        },
      },
    );
  };

  /** Tells the screen which of the files it read are different now. */
  const sweep = async () => {
    timer = null;
    if (closed) return;
    if (restart) {
      restart = false;
      touched.clear();
      await start();
      return;
    }
    const named = [...touched];
    touched.clear();
    const changed: string[] = [];
    const paths = new Set([...reads.keys(), ...named.filter((p) => histories.has(p))]);
    for (const path of paths) {
      const known = reads.has(path) ? reads.get(path)! : null;
      let now: number | null = null;
      try {
        now = versionOf((await vfs.readFile(projectId, path)).updatedAt);
      } catch {
        now = null;
      }
      const ours = expected.get(path);
      if (ours && ours.version === now) {
        // This host wrote it: the screen made the edit itself, or is told of an undo.
        expected.delete(path);
        if (ours.tell) changed.push(path);
        continue;
      }
      // A content event names a path whose version may not have moved within the clock's grain.
      if (now !== known || named.includes(path)) {
        if (reads.has(path)) reads.set(path, now);
        changed.push(path);
        // Someone else changed it: an edit cannot be undone across theirs, and their change
        // ends the person's burst of edits.
        expected.delete(path);
        burst = false;
        const h = histories.get(path);
        if (h && (h.undo.length || h.redo.length)) {
          histories.delete(path);
          if (path === document) announce(true);
        }
      }
    }
    if (closed) return;
    for (const path of changed) if (reads.has(path)) sandbox?.send('changed', { path });
  };

  const schedule = () => {
    if (timer === null) timer = setTimeout(() => void sweep(), SETTLE_MS);
  };
  const onFiles = () => schedule();
  const onContent = (event: Event) => {
    const detail = (event as CustomEvent<{ projectId?: string; path?: string }>).detail;
    if (detail?.projectId && detail.projectId !== projectId) return;
    if (typeof detail?.path === 'string') {
      if (detail.path.startsWith(app.folder)) restart = true;
      else touched.add(detail.path);
    }
    schedule();
  };
  window.addEventListener('filesChanged', onFiles);
  window.addEventListener('fileContentChanged', onContent);

  void start();

  return {
    setDocument: (path) => {
      if (closed || path === document) return;
      document = path;
      clearAppSelection(projectId);
      sandbox?.send('document', { path });
      announce();
    },
    setTheme: (next) => {
      if (closed || next === theme) return;
      theme = next;
      sandbox?.send('theme', { theme: next });
    },
    setBusy: (next) => {
      if (closed || next === busy) return;
      busy = next;
      // A run's end starts a new burst: the next edit is checkpointed again.
      if (!busy) burst = false;
      sandbox?.send('busy', { busy });
    },
    undo: () => step('undo'),
    redo: () => step('redo'),
    close: () => {
      closed = true;
      if (timer !== null) clearTimeout(timer);
      window.removeEventListener('filesChanged', onFiles);
      window.removeEventListener('fileContentChanged', onContent);
      clearAppSelection(projectId);
      sandbox?.destroy();
      sandbox = null;
    },
  };
}

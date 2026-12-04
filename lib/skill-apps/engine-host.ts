/**
 * The engines running in this tab: one per project and skill folder, loaded on first use, kept
 * between calls, and started again when a file of the skill changes.
 *
 * Calls to one engine run one at a time. A call past its limit stops the engine (the frame goes)
 * and the next call starts a fresh one. An engine unused for a few minutes is stopped.
 *
 * What an engine may read comes through `ctx` (answered by `./context.ts`): project files, the project's paths,
 * and files of its own folder. Every path a call read is reported back with its result, so a later
 * write to one of them can be traced to the documents whose check read it.
 */

import type { VirtualFileSystem } from '@/lib/vfs';
import { EngineSandbox, type CallOutcome, type EngineFunction } from '@/lib/sandbox/engine-sandbox';
import { answerContext, folderFiles, signatureOf } from './context';
import { planModules } from './modules';
import type { ProjectApp } from './registry';

const LOAD_LIMIT_MS = 20_000;
const IDLE_MS = 5 * 60_000;

interface Running {
  sandbox: EngineSandbox;
  signature: string;
  idle: ReturnType<typeof setTimeout> | null;
  /** The call running now, for `ctx` to answer on its behalf. */
  current: { reads: Set<string>; onProgress?: (text: string) => void } | null;
}

const engines = new Map<string, Running>();
/** The last call queued for each engine: a call waits for the one before it. */
const queues = new Map<string, Promise<void>>();

export interface EngineCall {
  fn: EngineFunction;
  verb?: string;
  args: unknown[];
  limitMs: number;
  onProgress?: (text: string) => void;
}

export type EngineOutcome = CallOutcome & {
  /** Project paths the call read through `ctx.read`. */
  reads: string[];
  /** Not run at all: there was no tab to run it in (server runs and MCP, `./engines.ts`). */
  unavailable?: boolean;
};

function stop(key: string): void {
  const running = engines.get(key);
  if (!running) return;
  engines.delete(key);
  if (running.idle) clearTimeout(running.idle);
  running.sandbox.terminate();
}

/** Stops every engine of a project, or every engine. */
export function stopEngines(projectId?: string): void {
  for (const key of [...engines.keys()]) {
    if (!projectId || key.startsWith(`${projectId}\u0000`)) stop(key);
  }
}

async function start(vfs: VirtualFileSystem, projectId: string, app: ProjectApp, key: string): Promise<Running | { error: string }> {
  const files = await folderFiles(vfs, projectId, app.folder);
  const signature = signatureOf(files);
  const existing = engines.get(key);
  if (existing && existing.signature === signature && existing.sandbox.alive) return existing;
  if (existing) stop(key);

  const planned = await planModules(
    async (path) => {
      const f = files.get(path);
      return f && typeof f.content === 'string' ? f.content : null;
    },
    app.manifest.engine,
    app.manifest.imports,
  );
  if (!planned.ok) return { error: planned.error };

  // Assigned before the sandbox exists, so `ctx` calls made while loading find it.
  let running: Running | null = null;
  const sandbox = new EngineSandbox(
    (op, args) => answerContext(vfs, projectId, app.folder, files, op, args, (path) => running?.current?.reads.add(path)),
    (text) => running?.current?.onProgress?.(text),
  );
  running = { sandbox, signature, idle: null, current: null };
  const loaded = await sandbox.load(planned.plan, LOAD_LIMIT_MS);
  if (!loaded.ok) {
    sandbox.terminate();
    return { error: loaded.error };
  }
  engines.set(key, running);
  return running;
}

/** Runs one engine function. Starts the engine first when it is not running or its files changed. */
export async function callEngine(vfs: VirtualFileSystem, projectId: string, app: ProjectApp, call: EngineCall): Promise<EngineOutcome> {
  const key = `${projectId}\u0000${app.folder}`;
  const before = queues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const tail = before.then(() => mine);
  queues.set(key, tail);
  await before;

  try {
    const started = await start(vfs, projectId, app, key);
    if ('error' in started) return { ok: false, error: started.error, reads: [] };
    if (started.idle) clearTimeout(started.idle);
    const reads = new Set<string>();
    started.current = { reads, onProgress: call.onProgress };
    const outcome = await started.sandbox.call(call.fn, call.args, call.limitMs, call.verb);
    started.current = null;
    if (!started.sandbox.alive) stop(key);
    else started.idle = setTimeout(() => stop(key), IDLE_MS);
    return { ...outcome, reads: [...reads] };
  } finally {
    release();
    if (queues.get(key) === tail) queues.delete(key);
  }
}

/**
 * Where an app's engine runs for a command or a write. In a tab it runs here (`./engine-host.ts`).
 * A server run or an MCP call has no browser, so each call goes to an open tab of the account,
 * which runs it on its copy of the project and posts the result back
 * (`lib/server-generate/engine-requests.ts`, answered by `engine-delegation-handler.ts`).
 *
 * Results travel as JSON, so the bytes in them (a render, an export) are carried as base64.
 */

import type { VirtualFileSystem } from '@/lib/vfs';
import { arrayBufferToBase64, base64ToArrayBuffer } from '@/lib/vfs/binary-encoding';
import type { EngineCall, EngineOutcome } from './engine-host';
import type { ProjectApp } from './registry';

/** One engine call for a tab to run: the call without its progress callback, the app by its folder. */
export interface EngineJob {
  projectId: string;
  /** The skill's folder, `/.skills/<name>/`. */
  folder: string;
  /**
   * An engine function, or one of two things that are not the engine's and only the tab with the
   * project open can do: `selection`, what the person has selected in the app's screen, and
   * `preview`, showing `args[0]` in the preview pane.
   */
  fn: EngineCall['fn'] | 'selection' | 'preview';
  verb?: string;
  args: unknown[];
  limitMs: number;
}

/** Runs a job in an open tab, passing the lines the engine reports while it works to `onProgress`. */
export type RunEngineInBrowser = (job: EngineJob, onProgress?: (text: string) => void) => Promise<EngineOutcome>;

export type EngineRunner = (app: ProjectApp, call: EngineCall) => Promise<EngineOutcome>;

/**
 * The engines a project's commands and writes use: this tab's, or where there is no tab, the open
 * tab `inBrowser` reaches. Null when there is neither.
 */
export function engineRunner(vfs: VirtualFileSystem, projectId: string, inBrowser?: RunEngineInBrowser): EngineRunner | null {
  if (typeof window !== 'undefined') {
    return async (app, call) => {
      const { callEngine } = await import('./engine-host');
      return callEngine(vfs, projectId, app, call);
    };
  }
  if (!inBrowser) return null;
  return (app, call) => inBrowser(
    { projectId, folder: app.folder, fn: call.fn, ...(call.verb ? { verb: call.verb } : {}), args: call.args, limitMs: call.limitMs },
    call.onProgress,
  );
}

/**
 * A runner that stops asking once it has found no tab to run in, for the rest of one reply: with
 * no tab, every document a write touched would wait for one in turn.
 */
export function untilUnavailable(run: EngineRunner): EngineRunner {
  let gone: EngineOutcome | null = null;
  return async (app, call) => {
    if (gone) return gone;
    const outcome = await run(app, call);
    if (!outcome.ok && outcome.unavailable) gone = outcome;
    return outcome;
  };
}

const BYTES = '$bytes';
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
/** Deeper than any reply an engine gives; past it a value is dropped rather than walked. */
const MAX_DEPTH = 64;

/** A value with its bytes (`ArrayBuffer`, typed arrays) written as `{ "$bytes": "<base64>" }`. */
export function encodeBytes(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return null;
  if (value instanceof ArrayBuffer) return { [BYTES]: arrayBufferToBase64(value) };
  if (ArrayBuffer.isView(value)) {
    const view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return { [BYTES]: arrayBufferToBase64(view.slice().buffer) };
  }
  if (Array.isArray(value)) return value.map((v) => encodeBytes(v, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encodeBytes(v, depth + 1)]));
  }
  return value;
}

/** {@link encodeBytes} undone: each `{ "$bytes": "<base64>" }` becomes a `Uint8Array`. */
export function decodeBytes(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return null;
  if (Array.isArray(value)) return value.map((v) => decodeBytes(v, depth + 1));
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length === 1 && entries[0][0] === BYTES) {
      const data = entries[0][1];
      return typeof data === 'string' && BASE64.test(data) ? new Uint8Array(base64ToArrayBuffer(data)) : null;
    }
    return Object.fromEntries(entries.map(([k, v]) => [k, decodeBytes(v, depth + 1)]));
  }
  return value;
}

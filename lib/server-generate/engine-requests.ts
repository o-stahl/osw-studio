import { randomUUID } from 'crypto';
import { eventBus } from './singleton';
import { decodeBytes, type EngineJob } from '@/lib/skill-apps/engines';
import type { EngineOutcome } from '@/lib/skill-apps/engine-host';

/**
 * Skill app engine calls run for the server by an open workspace tab, as renders are
 * (`render-requests.ts`): an engine runs in a sandboxed frame, which only a browser has. A server
 * run's or an MCP client's app command, and the app write guard under their writes, emit
 * `engine_requested` on the account's channel; a tab that has the project claims it, runs the call
 * on its copy (`engine-delegation-handler.ts`) and posts the outcome back. Lines the engine reports
 * while it works come back as they happen.
 *
 * Pinned to globalThis, as `render-requests.ts` pins its requests: the tool that opens a request and
 * the route that answers it can each get their own copy of this module.
 */

/** A tab has this long to claim a call; none that has the project means none will. */
const CLAIM_TIMEOUT_MS = 6_000;
/**
 * After a claim, on top of the call's own limit: the tab catches up with the server's files and
 * loads the engine (up to 20 s in `engine-host.ts`) before the call starts.
 */
const START_MS = 45_000;
/** The longest call `app.json` may ask for. */
const MAX_LIMIT_MS = 600_000;

interface PendingCall {
  userId: string;
  claimed: boolean;
  limitMs: number;
  resolve: (outcome: EngineOutcome) => void;
  onClaim: () => void;
  onProgress?: (text: string) => void;
}

const g = globalThis as unknown as { __oswEngineCalls?: Map<string, PendingCall> };
g.__oswEngineCalls ??= new Map();
const calls = g.__oswEngineCalls;

export const NO_TAB = 'apps run in the browser, and no OSW Studio tab is open for this account. Open the workspace in a browser and try again';
const NO_PROJECT_TAB = 'apps run in the browser, and no open OSW Studio tab has this project. Open it in the workspace and try again';

export async function requestEngineCall(userId: string, job: EngineJob, onProgress?: (text: string) => void): Promise<EngineOutcome> {
  if (!eventBus.hasListener(userId)) return { ok: false, error: NO_TAB, reads: [], unavailable: true };
  const limitMs = Math.min(Math.max(job.limitMs, 0), MAX_LIMIT_MS);
  const requestId = randomUUID();
  const outcome = await new Promise<EngineOutcome>((resolve) => {
    let timer = setTimeout(() => finish({ ok: false, error: NO_PROJECT_TAB, reads: [], unavailable: true }), CLAIM_TIMEOUT_MS);
    const finish = (o: EngineOutcome) => {
      clearTimeout(timer);
      calls.delete(requestId);
      resolve(o);
    };
    calls.set(requestId, {
      userId,
      claimed: false,
      limitMs,
      resolve: finish,
      onProgress,
      onClaim: () => {
        clearTimeout(timer);
        const waited = Math.round((limitMs + START_MS) / 1000);
        timer = setTimeout(() => finish({ ok: false, error: `the OSW Studio tab running it did not answer within ${waited} s`, reads: [], unavailable: true }), limitMs + START_MS);
      },
    });
    eventBus.emit(`engine:${requestId}`, job.projectId, 'engine_requested', { requestId, job: { ...job, limitMs } }, userId);
  });
  eventBus.clearTask(`engine:${requestId}`);
  return outcome;
}

/** A tab taking a call, if no tab has; scoped to the account that asked. */
export function claimEngineCall(requestId: string, userId: string): boolean {
  const entry = calls.get(requestId);
  if (!entry || entry.userId !== userId || entry.claimed) return false;
  entry.claimed = true;
  entry.onClaim();
  return true;
}

/** A line the engine reported while it works, from the tab running it. */
export function engineCallProgress(requestId: string, userId: string, text: string): boolean {
  const entry = calls.get(requestId);
  if (!entry || entry.userId !== userId || !entry.claimed) return false;
  entry.onProgress?.(text.slice(0, 500));
  return true;
}

/** The claiming tab's outcome. */
export function settleEngineCall(requestId: string, userId: string, outcome: EngineOutcome): boolean {
  const entry = calls.get(requestId);
  if (!entry || entry.userId !== userId || !entry.claimed) return false;
  entry.resolve(outcome);
  return true;
}

const MAX_READS = 5000;

/**
 * A tab's outcome as the server takes it. The value is the engine's reply with its bytes decoded,
 * otherwise as the tab sent it: the commands and the guard check every reply field by field
 * (`lib/skill-apps/replies.ts`), as they do one from this tab's own engine.
 */
export function sanitizeEngineOutcome(body: unknown): EngineOutcome {
  const o = (body ?? {}) as Record<string, unknown>;
  const reads = Array.isArray(o.reads)
    ? o.reads.filter((p): p is string => typeof p === 'string' && p.startsWith('/')).slice(0, MAX_READS).map((p) => p.slice(0, 1000))
    : [];
  if (o.ok === true) return { ok: true, value: decodeBytes(o.value), reads };
  const error = typeof o.error === 'string' && o.error ? o.error.slice(0, 2000) : 'the tab could not run the engine';
  return { ok: false, error, ...(o.stopped === true ? { stopped: true } : {}), reads };
}

import { vfs } from '@/lib/vfs';
import { encodeBytes, type EngineJob } from '@/lib/skill-apps/engines';
import type { EngineOutcome } from '@/lib/skill-apps/engine-host';
import { showInPreview, type PreviewRequest } from '@/lib/skill-apps/preview-target';

/**
 * Skill app engine calls run in this tab for a server run or an MCP client (the server side is
 * `engine-requests.ts`).
 *
 * A request reaches every tab of the account. Only a tab that has the project claims it, and the
 * first to claim runs it; it waits for pulls of the project already under way, so the engine reads
 * what the server has. The skill is found by its folder in this tab's copy, pinned skills included.
 *
 * Two requests come the same way and are not the engine's: what is selected in an app's screen, and
 * what the `preview` command shows in the preview pane. Both belong to the tab that has the project
 * open in its workspace, and only that tab claims them.
 */

const ROUTE = '/api/server-generate/engine-call';
/** Progress lines go out no more often than this; the newest one waiting is the one sent. */
const PROGRESS_EVERY_MS = 500;

const post = (body: Record<string, unknown>) => fetch(ROUTE, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

/** Sends the newest progress line, at most one request in flight and one every {@link PROGRESS_EVERY_MS}. */
function progressSender(requestId: string) {
  let waiting: string | null = null;
  let busy = false;
  const flush = async () => {
    if (busy || waiting === null) return;
    busy = true;
    const progress = waiting;
    waiting = null;
    try {
      await post({ requestId, progress });
    } catch {
      // A lost line is not worth more than the next one.
    }
    setTimeout(() => {
      busy = false;
      void flush();
    }, PROGRESS_EVERY_MS);
  };
  return (text: string) => {
    waiting = text;
    void flush();
  };
}

const SKILL_FOLDER = /^\/\.skills\/[^/]+\/$/;

function validJob(job: unknown): job is EngineJob {
  const j = job as Partial<EngineJob> | null;
  if (!j || typeof j.projectId !== 'string' || typeof j.folder !== 'string' || !Array.isArray(j.args) || typeof j.limitMs !== 'number') return false;
  if (j.fn === 'preview') return true;
  return SKILL_FOLDER.test(j.folder) && (j.fn === 'validate' || j.fn === 'check' || j.fn === 'verb' || j.fn === 'selection');
}

/** What a `preview` job asks the pane to show, read field by field, or null. */
function previewRequest(show: unknown): PreviewRequest | null {
  const s = show as { kind?: unknown; path?: unknown; folder?: unknown } | null;
  if (!s || typeof s.path !== 'string' || !s.path.startsWith('/')) return null;
  if (s.kind === 'page' || s.kind === 'image') return { kind: s.kind, path: s.path };
  return s.kind === 'document' && typeof s.folder === 'string' && SKILL_FOLDER.test(s.folder) ? { kind: 'document', path: s.path, folder: s.folder } : null;
}

export async function handleEngineRequested(
  data: { requestId: string; job: EngineJob },
  synced: (projectId: string) => Promise<void>,
  /** The project open in this tab's workspace, or null. */
  openProject: () => string | null = () => null,
): Promise<void> {
  const { requestId, job } = data;
  if (typeof requestId !== 'string' || !validJob(job)) return;
  // The screen and the preview pane belong to the tab that has the project open: no other answers.
  const ofThePane = job.fn === 'selection' || job.fn === 'preview';
  const show = job.fn === 'preview' ? previewRequest(job.args[0]) : null;
  if (ofThePane && (openProject() !== job.projectId || (job.fn === 'preview' && !show))) return;
  try {
    await vfs.init();
    await vfs.getProject(job.projectId);
  } catch {
    return;
  }
  const claim = await post({ requestId, claim: true }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!claim?.granted) return;

  let outcome: EngineOutcome;
  try {
    if (job.fn === 'selection') {
      const { appSelection } = await import('@/lib/skill-apps/selection');
      await post({ requestId, outcome: { ok: true, value: appSelection(job.projectId), reads: [] } });
      return;
    }
    if (job.fn === 'preview') {
      // What is shown may have been written by the same command line, so the pulls land first.
      await synced(job.projectId).catch(() => {});
      const still = openProject() === job.projectId;
      if (still) showInPreview(job.projectId, show!);
      await post({ requestId, outcome: still ? { ok: true, value: true, reads: [] } : { ok: false, error: 'the project was closed before it could be shown', reads: [] } });
      return;
    }
    await synced(job.projectId);
    const { listProjectApps } = await import('@/lib/skill-apps/registry');
    const { apps } = await listProjectApps(vfs, job.projectId);
    const app = apps.find((a) => a.folder === job.folder);
    if (!app) {
      outcome = { ok: false, error: `the open OSW Studio tab has no skill app at ${job.folder}`, reads: [] };
    } else {
      const { callEngine } = await import('@/lib/skill-apps/engine-host');
      const ran = await callEngine(vfs, job.projectId, app, {
        fn: job.fn,
        ...(job.verb ? { verb: job.verb } : {}),
        args: job.args,
        limitMs: job.limitMs,
        onProgress: progressSender(requestId),
      });
      outcome = ran.ok
        ? { ok: true, value: ran.value, reads: ran.reads }
        : { ok: false, error: ran.error, ...(ran.stopped ? { stopped: true } : {}), reads: ran.reads };
    }
  } catch (error) {
    outcome = { ok: false, error: error instanceof Error ? error.message : String(error), reads: [] };
  }
  try {
    await post({ requestId, outcome: outcome.ok ? { ...outcome, value: encodeBytes(outcome.value) } : outcome });
  } catch {
    // The server's own timeout tells the caller.
  }
}

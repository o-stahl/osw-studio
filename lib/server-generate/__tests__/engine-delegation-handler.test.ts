// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { modellerFiles } from '@/lib/skill-apps/__tests__/fixtures';

vi.mock('@/lib/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/utils')>()),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const callEngine = vi.fn();
vi.mock('@/lib/skill-apps/engine-host', () => ({ callEngine: (...args: unknown[]) => callEngine(...args) }));
const shown: unknown[] = [];
vi.mock('@/lib/skill-apps/preview-target', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/skill-apps/preview-target')>()),
  showInPreview: (projectId: string, request: unknown) => { shown.push([projectId, request]); },
}));

import { vfs } from '@/lib/vfs';
import { handleEngineRequested } from '../engine-delegation-handler';

/**
 * This tab's side of running a skill app's engine for the server: it claims only a call for a
 * project it has, runs it once the pulls under way have landed, sends the engine's progress lines
 * no faster than one every half second, and posts the outcome with its bytes as base64.
 */

globalThis.indexedDB = new IDBFactory();
const calls: Record<string, unknown>[] = [];
let granted = true;

beforeEach(() => {
  calls.length = 0;
  shown.length = 0;
  granted = true;
  callEngine.mockReset();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
    expect(url).toBe('/api/server-generate/engine-call');
    const body = JSON.parse(init.body);
    calls.push(body);
    return { ok: true, json: async () => ({ granted }) };
  }));
});
afterEach(() => vi.useRealTimers());

async function project(files: Record<string, string> = modellerFiles()): Promise<string> {
  await vfs.init();
  const p = await vfs.createProject('Scene', 'fixture', `p-engine-${Math.random().toString(36).slice(2)}`);
  for (const [path, content] of Object.entries(files)) await vfs.createFile(p.id, path, content, { silent: true });
  return p.id;
}
const job = (projectId: string, extra: Record<string, unknown> = {}) => ({ projectId, folder: '/.skills/modeller/', fn: 'validate' as const, args: [{ path: '/a.scene.json', text: '{}' }], limitMs: 5000, ...extra });

describe('handleEngineRequested', () => {
  it('claims, waits for the pulls under way, runs the call on this copy and posts the outcome', async () => {
    const id = await project();
    const order: string[] = [];
    callEngine.mockImplementation(async (fs: unknown, projectId: string, app: { folder: string }, call: { fn: string; args: unknown[]; limitMs: number }) => {
      order.push('ran');
      expect([fs === vfs, projectId, app.folder, call.fn, call.args, call.limitMs]).toEqual([true, id, '/.skills/modeller/', 'validate', [{ path: '/a.scene.json', text: '{}' }], 5000]);
      return { ok: true, value: [], reads: ['/b.txt'], verbs: ['check'] };
    });
    const synced = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); order.push('synced'); };
    await handleEngineRequested({ requestId: 'e1', job: job(id) }, synced);
    expect(order).toEqual(['synced', 'ran']);
    expect(calls).toEqual([{ requestId: 'e1', claim: true }, { requestId: 'e1', outcome: { ok: true, value: [], reads: ['/b.txt'] } }]);
  });

  it('posts the bytes a verb made as base64', async () => {
    const id = await project();
    callEngine.mockResolvedValue({ ok: true, value: { image: new Uint8Array([1, 2, 3]), type: 'image/png' }, reads: [] });
    await handleEngineRequested({ requestId: 'e2', job: job(id, { fn: 'verb', verb: 'render' }) }, async () => {});
    expect(calls[1]).toEqual({ requestId: 'e2', outcome: { ok: true, value: { image: { $bytes: 'AQID' }, type: 'image/png' }, reads: [] } });
  });

  it('leaves a call for a project it does not have, or one it cannot read, to another tab', async () => {
    const id = await project();
    await handleEngineRequested({ requestId: 'e3', job: job('not-here') }, async () => {});
    await handleEngineRequested({ requestId: 'e4', job: { ...job(id), folder: '/elsewhere/' } }, async () => {});
    await handleEngineRequested({ requestId: 'e4', job: { ...job(id), fn: 'eval' as never } }, async () => {});
    expect(calls).toEqual([]);
  });

  it('runs nothing when another tab claimed it first', async () => {
    const id = await project();
    granted = false;
    await handleEngineRequested({ requestId: 'e5', job: job(id) }, async () => {});
    expect(callEngine).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
  });

  it('answers `selection` from what is selected in this tab\'s screen, without running an engine', async () => {
    const id = await project();
    const { setAppSelection, clearAppSelection } = await import('@/lib/skill-apps/selection');
    const selection = (requestId: string) => ({ requestId, job: { projectId: id, folder: '/.skills/modeller/', fn: 'selection' as const, args: [], limitMs: 5000 } });
    setAppSelection(id, '/a.scene.json', ['mug', 'table.top']);
    await handleEngineRequested(selection('s1'), async () => { throw new Error('a selection does not wait for a pull'); }, () => id);
    clearAppSelection(id);
    await handleEngineRequested(selection('s2'), async () => {}, () => id);
    expect(callEngine).not.toHaveBeenCalled();
    expect(calls).toEqual([
      { requestId: 's1', claim: true }, { requestId: 's1', outcome: { ok: true, value: { path: '/a.scene.json', ids: ['mug', 'table.top'] }, reads: [] } },
      { requestId: 's2', claim: true }, { requestId: 's2', outcome: { ok: true, value: null, reads: [] } },
    ]);
  });

  it('leaves `selection` and `preview` to the tab that has the project open', async () => {
    const id = await project();
    const job = (fn: 'selection' | 'preview') => ({ projectId: id, folder: '/.skills/modeller/', fn, args: fn === 'preview' ? [{ kind: 'page', path: '/' }] : [], limitMs: 5000 });
    await handleEngineRequested({ requestId: 'o1', job: job('selection') }, async () => {});
    await handleEngineRequested({ requestId: 'o2', job: job('selection') }, async () => {}, () => 'another-project');
    await handleEngineRequested({ requestId: 'o3', job: job('preview') }, async () => {}, () => null);
    expect(calls).toEqual([]);
    expect(shown).toEqual([]);
  });

  it('shows what `preview` asks for once the pulls have landed, and says it did', async () => {
    const id = await project();
    const order: string[] = [];
    const synced = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); order.push('synced'); };
    const scene = { kind: 'document', path: '/a.scene.json', folder: '/.skills/modeller/' };
    await handleEngineRequested({ requestId: 'v1', job: { projectId: id, folder: '/.skills/modeller/', fn: 'preview', args: [scene], limitMs: 5000 } }, synced, () => id);
    await handleEngineRequested({ requestId: 'v2', job: { projectId: id, folder: '', fn: 'preview', args: [{ kind: 'page', path: '/about', extra: 'dropped' }], limitMs: 5000 } }, synced, () => id);
    await handleEngineRequested({ requestId: 'v3', job: { projectId: id, folder: '', fn: 'preview', args: [{ kind: 'image', path: '/r.png' }], limitMs: 5000 } }, async () => { throw new Error('offline'); }, () => id);
    expect(order).toEqual(['synced', 'synced']);
    expect(shown).toEqual([[id, scene], [id, { kind: 'page', path: '/about' }], [id, { kind: 'image', path: '/r.png' }]]);
    expect(calls.filter((c) => 'outcome' in c)).toEqual(['v1', 'v2', 'v3'].map((requestId) => ({ requestId, outcome: { ok: true, value: true, reads: [] } })));
    expect(callEngine).not.toHaveBeenCalled();
  });

  it.each([
    [{ kind: 'document', path: '/a.scene.json' }],
    [{ kind: 'document', path: '/a.scene.json', folder: '/elsewhere/' }],
    [{ kind: 'frame', path: '/a' }],
    [{ kind: 'page', path: 'https://elsewhere.example/' }],
    [{ kind: 'page' }],
    [null],
  ])('does not take a `preview` it cannot read: %j', async (show) => {
    const id = await project();
    await handleEngineRequested({ requestId: 'x1', job: { projectId: id, folder: '', fn: 'preview', args: [show], limitMs: 5000 } }, async () => {}, () => id);
    expect(calls).toEqual([]);
    expect(shown).toEqual([]);
  });

  it('shows nothing when the project was closed while the files were coming, and says so', async () => {
    const id = await project();
    let open: string | null = id;
    await handleEngineRequested({ requestId: 'c1', job: { projectId: id, folder: '', fn: 'preview', args: [{ kind: 'page', path: '/' }], limitMs: 5000 } }, async () => { open = null; }, () => open);
    expect(shown).toEqual([]);
    expect(calls.at(-1)).toEqual({ requestId: 'c1', outcome: { ok: false, error: 'the project was closed before it could be shown', reads: [] } });
  });

  it('says so when its copy has no such skill', async () => {
    const id = await project({ '/index.html': '<h1>Hi</h1>' });
    await handleEngineRequested({ requestId: 'e6', job: job(id) }, async () => {});
    expect(calls[1]).toEqual({ requestId: 'e6', outcome: { ok: false, error: 'the open OSW Studio tab has no skill app at /.skills/modeller/', reads: [] } });
  });

  it('sends progress lines as they come, the newest one waiting at most every half second', async () => {
    const id = await project();
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    let report!: (line: string) => void;
    let finish!: () => void;
    callEngine.mockImplementation(async (_fs: unknown, _p: string, _app: unknown, call: { onProgress: (t: string) => void }) => {
      report = call.onProgress;
      await new Promise<void>((resolve) => { finish = resolve; });
      return { ok: true, value: null, reads: [] };
    });
    const handled = handleEngineRequested({ requestId: 'e7', job: job(id, { fn: 'check' }) }, async () => {});
    await vi.waitFor(() => expect(report).toBeTypeOf('function'));
    report('one');
    report('two');
    report('three');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.slice(1)).toEqual([{ requestId: 'e7', progress: 'one' }]);
    await vi.advanceTimersByTimeAsync(500);
    expect(calls.slice(1)).toEqual([{ requestId: 'e7', progress: 'one' }, { requestId: 'e7', progress: 'three' }]);
    finish();
    await handled;
    expect(calls.at(-1)).toEqual({ requestId: 'e7', outcome: { ok: true, value: null, reads: [] } });
  });
});

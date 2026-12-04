import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { readFileSync } from 'fs';
import path from 'path';
import { modellerFile, MODELLER_DIR } from './fixtures';

/**
 * Skill apps on a server run and over MCP, where the process has no browser. Each engine call goes
 * to an open tab of the account, which runs it on its own copy of the project and posts the
 * outcome back. Here the server's copy and the tab's are two databases, the tab is a listener on the
 * account's channel that runs the real handler, and its requests reach the real route.
 */

vi.mock('server-only', () => ({}));
vi.mock('@/lib/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/utils')>()),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@/lib/auth/session', () => ({ getSession: async () => ({ userId: 'u1' }) }));

// The server's copy is what the shell and the guard use; the tab's is what the tab's handler uses.
let serverVfs: import('@/lib/vfs').VirtualFileSystem;
let tabVfs: import('@/lib/vfs').VirtualFileSystem;
vi.mock('@/lib/vfs', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/vfs')>();
  return {
    ...real,
    get vfs() { return tabVfs; },
    getActiveVFS: () => serverVfs,
  };
});

// The engine runs in-process in place of the sandboxed frame. It notes which copy it was given.
const ran: Array<{ fn: string; copy: 'tab' | 'server' | 'other' }> = [];
let picture: Uint8Array | null = null;
vi.mock('@/lib/skill-apps/engine-host', () => ({
  callEngine: async (fs: unknown, _p: string, _app: unknown, call: { fn: string; verb?: string; args: unknown[]; onProgress?: (t: string) => void }) => {
    ran.push({ fn: call.verb ? `verb:${call.verb}` : call.fn, copy: fs === tabVfs ? 'tab' : fs === serverVfs ? 'server' : 'other' });
    if (call.verb === 'render') {
      call.onProgress?.('lighting the scene');
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { ok: true, value: { image: picture, type: 'image/png', width: 2, height: 1, caption: 'the scene from the front' }, reads: [], verbs: [] };
    }
    const engine = await import(`${MODELLER_DIR}/engine.js`);
    const value = call.fn === 'verb' ? await engine.verbs[call.verb!](...call.args) : await engine[call.fn](...call.args);
    return { ok: true, value, reads: [], verbs: [] };
  },
}));

// The preview pane is the tab's: what it was told to show is noted here.
const paneShowed: unknown[] = [];
vi.mock('@/lib/skill-apps/preview-target', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/skill-apps/preview-target')>()),
  showInPreview: (_projectId: string, request: unknown) => { paneShowed.push(request); },
}));

import { VirtualFileSystem } from '@/lib/vfs';
import { IndexedDBAdapter } from '@/lib/vfs/adapters/indexeddb-adapter';
import { eventBus } from '@/lib/server-generate/singleton';
import { requestEngineCall } from '@/lib/server-generate/engine-requests';
import { requestPreview } from '@/lib/server-generate/preview-requests';
import { clearAppSelection, setAppSelection } from '../selection';
import type { PreviewRequest } from '../preview-target';
import { handleEngineRequested } from '@/lib/server-generate/engine-delegation-handler';
import { POST } from '@/app/api/server-generate/engine-call/route';
import { NextRequest } from 'next/server';
import { libraryIndex } from '../library';
import { ensurePinnedMounts } from '../pins';
import { beginAppWriteGuard } from '../write-guard';
import { forgetStates } from '../checks';
import type { RunEngineInBrowser } from '../engines';

const EXAMPLE = modellerFile('examples/dining.scene.json');
const TEAK = EXAMPLE.replace('"on": "table", "at": [0.55, 0.25], "material": "glaze"', '"on": "table", "at": [0.55, 0.25], "material": "teak"');
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 255, 7]);

// The tab's requests go to the route, as a browser's would.
const routed: string[] = [];
beforeAll(() => {
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    routed.push(body.claim ? 'claim' : 'progress' in body ? 'progress' : 'outcome');
    return POST(new NextRequest(new URL(String(input), 'http://localhost'), { method: 'POST', body: init?.body as string }));
  }) as typeof fetch;
});

/** The account's tab: answers engine calls after bringing its copy up to the server's (a pull). */
const events: string[] = [];
let tabOpen: ((e: { event: string; data: Record<string, unknown> }) => void) | null = null;
function openTab(user = 'u1', openProject: () => string | null = () => id) {
  tabOpen = (e) => {
    events.push(e.event);
    if (e.event !== 'engine_requested') return;
    void handleEngineRequested(e.data as never, async (projectId) => {
      for (const p of await serverVfs.listFilePaths(projectId)) {
        const content = (await serverVfs.readFile(projectId, p)).content;
        if (await tabVfs.fileExists(projectId, p)) await tabVfs.updateFile(projectId, p, content);
        else await tabVfs.createFile(projectId, p, content);
      }
    }, openProject);
  };
  eventBus.addListener(user, tabOpen as never);
}

let seq = 0;
let id = '';
beforeEach(async () => {
  ran.length = 0;
  routed.length = 0;
  events.length = 0;
  paneShowed.length = 0;
  picture = PNG;
  forgetStates();
  serverVfs = new VirtualFileSystem(new IndexedDBAdapter(`server-${++seq}`));
  tabVfs = new VirtualFileSystem(new IndexedDBAdapter(`tab-${seq}`));
  await serverVfs.init();
  await tabVfs.init();
  id = `p-server-${seq}`;
  for (const copy of [serverVfs, tabVfs]) {
    await copy.createProject('scene', '', id);
    await copy.createFile(id, '/.skills.json', '{ "modeller": "0.1.0" }\n', { silent: true });
  }
  await serverVfs.createFile(id, '/dining.scene.json', EXAMPLE, { silent: true });
  await ensurePinnedMounts(serverVfs, id);
});
afterEach(() => {
  if (tabOpen) eventBus.removeListener('u1', tabOpen as never);
  tabOpen = null;
});

/** A command as a server run's agent or an MCP client runs it. */
async function bash(command: string, extra: Record<string, unknown> = {}, user = 'u1'): Promise<string> {
  const { toolRegistry } = await import('@/lib/llm/tool-registry');
  const call = { id: 't', type: 'function' as const, function: { name: 'bash', arguments: JSON.stringify({ command }) } };
  return String(await toolRegistry.execute(call, id, {
    agentType: 'orchestrator',
    permissionMode: 'auto',
    runEngineInBrowser: ((job, onProgress) => requestEngineCall(user, job, onProgress)) satisfies RunEngineInBrowser,
    ...extra,
  } as never));
}
const write = (p: string, text: string) => bash(`cat > ${p} << 'EOF'\n${text}\nEOF`);
const serverText = async (p: string) => String((await serverVfs.readFile(id, p)).content);

describe('an app command where there is no browser', () => {
  it('runs in the open tab, on the tab\'s copy once it has the server\'s files', async () => {
    openTab();
    expect(typeof window).toBe('undefined');
    expect(await tabVfs.fileExists(id, '/dining.scene.json')).toBe(false);
    expect(await bash('modeller check')).toBe('/dining.scene.json: no problems; checked 5 objects, 5 parts');
    expect(ran).toEqual([{ fn: 'validate', copy: 'tab' }, { fn: 'check', copy: 'tab' }]);
    expect(await tabVfs.fileExists(id, '/dining.scene.json')).toBe(true);
    expect(routed).toEqual(['claim', 'outcome', 'claim', 'outcome']);
  });

  it('runs a pinned skill, which the tab shows from its own library', async () => {
    openTab();
    expect(await bash('modeller show /dining.scene.json mug')).toMatch(/^\/dining\.scene\.json\nmug +cylinder r 0\.04/);
    expect(tabVfs.pinnedSkillPaths(id)).toContain('/.skills/modeller/engine.js');
  });

  it('saves a picture with --out on the server: its bytes travel back from the tab', async () => {
    openTab();
    const progress: unknown[] = [];
    const out = await bash('modeller render --out /.work/front.png', { onProgress: (event: string, data: unknown) => progress.push([event, data]) });
    expect(out.split('\n')[0]).toBe(`/dining.scene.json: saved /.work/front.png (${PNG.byteLength} bytes): the scene from the front, 2×1`);
    expect(new Uint8Array((await serverVfs.readFile(id, '/.work/front.png')).content as ArrayBuffer)).toEqual(PNG);
    expect(ran.map((r) => r.copy)).toEqual(['tab', 'tab', 'tab']);
    expect(progress).toContainEqual(['app_progress', { command: 'modeller', text: 'lighting the scene' }]);
  });

  it('shows a picture to the model on a server run', async () => {
    openTab();
    const images: Array<{ data: string; mediaType: string }> = [];
    const out = await bash('modeller render', { onImages: (shots: typeof images) => images.push(...shots), imageInput: true });
    expect(out.split('\n')[0]).toBe('/dining.scene.json: the scene from the front, 2×1');
    expect(images).toHaveLength(1);
    expect(Buffer.from(images[0].data, 'base64')).toEqual(Buffer.from(PNG));
  });

  it('says so at once when no tab is open for the account', async () => {
    const out = await bash('modeller check', {}, 'nobody');
    expect(out).toContain('modeller: apps run in the browser, and no OSW Studio tab is open for this account. Open the workspace in a browser and try again');
    expect(ran).toEqual([]);
  });
});

describe('the preview pane and the screen where there is no browser', () => {
  const preview = (user = 'u1') => ({ onPreviewRequested: (show: PreviewRequest) => requestPreview(user, id, show) });

  it('`preview` is shown by the tab that has the project open, which has the file by then', async () => {
    openTab();
    await serverVfs.createFile(id, '/renders/top.png', 'png', { silent: true });
    expect(await bash('preview /dining.scene.json', preview())).toBe('Preview shows /dining.scene.json in the modeller screen, and follows each change to the file. `preview /` brings the site back.');
    expect(await bash('preview /renders/top.png', preview())).toBe('Preview shows /renders/top.png. `preview /` brings the site back.');
    expect(await bash('preview /about', preview())).toBe('Preview navigated to /about');
    expect(paneShowed).toEqual([{ kind: 'document', path: '/dining.scene.json', folder: '/.skills/modeller/' }, { kind: 'image', path: '/renders/top.png' }, { kind: 'page', path: '/about' }]);
    expect(await tabVfs.fileExists(id, '/renders/top.png')).toBe(true);
    expect(routed).toEqual(['claim', 'outcome', 'claim', 'outcome', 'claim', 'outcome']);
    expect(ran).toEqual([]);
  });

  it('`preview` says there is no pane when no tab is open, at once', async () => {
    expect(await bash('preview /dining.scene.json', preview())).toBe('Error: preview: the preview pane is in an OSW Studio tab, and none has this project open. Open the project in OSW Studio to see it.');
    expect(paneShowed).toEqual([]);
  });

  // The six seconds a tab has to take a request pass on a fake clock, moved on once the request is out.
  it('`preview` says so when a tab is open on another project, after waiting for one to take it', async () => {
    openTab('u1', () => 'another-project');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let answered = false;
      const out = bash('preview /dining.scene.json', preview()).finally(() => { answered = true; });
      // setImmediate stays real: the databases run on it, and so can this wait.
      for (let i = 0; i < 10_000 && !events.includes('engine_requested'); i++) await new Promise((resolve) => setImmediate(resolve));
      expect(events).toContain('engine_requested');
      await vi.advanceTimersByTimeAsync(5_999);
      expect(answered).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await out).toBe('Error: preview: the preview pane is in an OSW Studio tab, and none has this project open. Open the project in OSW Studio to see it.');
    } finally {
      vi.useRealTimers();
    }
    expect(paneShowed).toEqual([]);
    expect(routed).toEqual([]);
  });

  it('`selection` is answered by the tab that has the project open', async () => {
    openTab();
    setAppSelection(id, '/dining.scene.json', ['mug']);
    try {
      expect(await bash('modeller selection')).toBe('/dining.scene.json: the user has selected `mug`\nIn detail: modeller show /dining.scene.json mug');
    } finally {
      clearAppSelection(id);
    }
    expect(await bash('modeller selection')).toBe('nothing is selected. The user selects in the modeller screen; `preview <document>` opens it.');
    expect(ran).toEqual([]);
  });

  it('`selection` says where the screen is when no tab is open', async () => {
    expect(await bash('modeller selection')).toBe('Error: modeller selection: the modeller screen is in an OSW Studio tab, and none has this project open. Open the project in OSW Studio.');
  });
});

describe('the app write guard where there is no browser', () => {
  it('refuses a breaking write and puts the server\'s file back', async () => {
    openTab();
    const out = await write('/dining.scene.json', TEAK);
    expect(out.split('\n')[0]).toBe('Error: Not written: /dining.scene.json would no longer load. The file is as it was.');
    expect(await serverText('/dining.scene.json')).toBe(EXAMPLE);
    expect(ran.every((r) => r.copy === 'tab')).toBe(true);
  });

  it('lets a write stand with no tab, says it was not checked, and asks once', async () => {
    let asked = 0;
    const guard = await beginAppWriteGuard(serverVfs, id, {
      inBrowser: (job, onProgress) => { asked++; return requestEngineCall('nobody', job, onProgress); },
    });
    await serverVfs.updateFile(id, '/dining.scene.json', TEAK);
    await serverVfs.createFile(id, '/second.scene.json', EXAMPLE);
    const notes = await guard!.finish();
    expect(notes.lead).toBe('');
    expect(notes.tail.split('\n\n')).toEqual([
      '/dining.scene.json: written; not checked: apps run in the browser, and no OSW Studio tab is open for this account. Open the workspace in a browser and try again',
      '/second.scene.json: written; not checked: apps run in the browser, and no OSW Studio tab is open for this account. Open the workspace in a browser and try again',
    ]);
    expect(await serverText('/dining.scene.json')).toBe(TEAK);
    expect(asked).toBe(1);
  });

  it('guards an MCP files_write, telling the tab before the engine reads its copy', async () => {
    openTab();
    const { writeProjectFile } = await import('@/lib/mcp/files');
    const adapter = (serverVfs as unknown as { adapter: Parameters<typeof writeProjectFile>[0] }).adapter;
    const written = await writeProjectFile(adapter, { userId: 'u1', clientLabel: 'test' }, id, '/dining.scene.json', TEAK);
    expect(written.note?.split('\n')[0]).toBe('Error: Not written: /dining.scene.json would no longer load. The file is as it was.');
    expect(await serverText('/dining.scene.json')).toBe(EXAMPLE);
    // Told before the first engine call, and again after the file was put back.
    expect(events.filter((e) => e !== 'engine_requested')).toEqual(['mcp_project_changed', 'mcp_project_changed']);
    expect(events[0]).toBe('mcp_project_changed');
  });
});

describe('the built-in library on the server', () => {
  it('is read from public/skill-apps', async () => {
    const library = await libraryIndex();
    expect(library.get('modeller')?.version).toBe(JSON.parse(modellerFile('app.json')).version);
    expect(library.has('skill-authoring')).toBe(true);
  });

  it('is shown by every file system made for the project, as each MCP call makes its own', async () => {
    const another = new VirtualFileSystem(new IndexedDBAdapter(`server-${seq}`));
    await another.init();
    expect(another.pinnedSkillPaths(id)).toEqual([]);
    await ensurePinnedMounts(another, id);
    expect(String((await another.readFile(id, '/.skills/modeller/app.json')).content)).toBe(modellerFile('app.json'));
    const three = readFileSync(path.join(MODELLER_DIR, 'lib/three.js'), 'utf8');
    expect((await another.readFile(id, '/.skills/modeller/lib/three.js')).content).toBe(three);
  });

  it('lets `skill add` pin a skill on a server run', async () => {
    await serverVfs.deleteFile(id, '/.skills.json');
    const out = await bash('skill add modeller');
    expect(out.split('\n')[0]).toBe('Added modeller 0.1.0: pinned in /.skills.json, its files at /.skills/modeller/ (read-only).');
    expect(await serverText('/.skills.json')).toBe('{\n  "modeller": "0.1.0"\n}\n');
  });
});

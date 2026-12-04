// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { modellerFiles, modellerFile } from '@/lib/skill-apps/__tests__/fixtures';

/**
 * The `preview` command through the tool: in a tab it tells the pane what to show; on a server run
 * or over MCP it asks an open tab to; and for what the pane cannot show it answers with an error and
 * asks for nothing, so a chain stops there.
 */

vi.mock('@/lib/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/utils')>()),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@/lib/skill-apps/engine-host', () => ({ callEngine: async () => ({ ok: true, value: [], reads: [] }) }));

import { vfs } from '@/lib/vfs';

globalThis.indexedDB = new IDBFactory();

let seq = 0;
let id = '';
const seen: Array<[string, unknown]> = [];
const note = (e: Event) => seen.push([e.type, (e as CustomEvent).detail ?? null]);
const realWindow = globalThis.window;

async function bash(command: string, ctx: Record<string, unknown> = {}): Promise<string> {
  const { toolRegistry } = await import('@/lib/llm/tool-registry');
  const call = { id: 't', type: 'function' as const, function: { name: 'bash', arguments: JSON.stringify({ command }) } };
  return String(await toolRegistry.execute(call, id, { agentType: 'orchestrator', ...ctx } as never));
}

beforeEach(async () => {
  seen.length = 0;
  await vfs.init();
  const p = await vfs.createProject('preview', 'fixture', `p-preview-${++seq}`);
  id = p.id;
  const files = { ...modellerFiles(), '/index.html': '<h1>Home</h1>', '/dining.scene.json': modellerFile('examples/dining.scene.json'), '/renders/top.png': 'png', '/data.json': '{}' };
  for (const [path, content] of Object.entries(files)) await vfs.createFile(p.id, path, content, { silent: true });
  realWindow.addEventListener('showPreview', note);
  realWindow.addEventListener('previewNavigate', note);
});
afterEach(() => {
  vi.unstubAllGlobals();
  realWindow.removeEventListener('showPreview', note);
  realWindow.removeEventListener('previewNavigate', note);
});

describe('preview in a tab', () => {
  it('shows a document in its app\'s screen', async () => {
    expect(await bash('preview /dining.scene.json')).toBe('Preview shows /dining.scene.json in the modeller screen, and follows each change to the file. `preview /` brings the site back.');
    expect(seen).toEqual([['showPreview', { projectId: id }], ['previewNavigate', { projectId: id, path: '/dining.scene.json', shown: { kind: 'document', path: '/dining.scene.json', folder: '/.skills/modeller/' } }]]);
  });

  it('shows a picture', async () => {
    expect(await bash('preview /renders/top.png')).toBe('Preview shows /renders/top.png. `preview /` brings the site back.');
    expect(seen.at(-1)).toEqual(['previewNavigate', { projectId: id, path: '/renders/top.png', shown: { kind: 'image', path: '/renders/top.png' } }]);
  });

  it('navigates the site for a page, as before, with or without the leading slash or a path at all', async () => {
    expect(await bash('preview /about')).toBe('Preview navigated to /about');
    expect(await bash('preview about')).toBe('Preview navigated to /about');
    expect(await bash('preview')).toBe('Preview navigated to /');
    expect(seen.filter(([t]) => t === 'previewNavigate').map(([, d]) => d)).toEqual([{ projectId: id, path: '/about', shown: null }, { projectId: id, path: '/about', shown: null }, { projectId: id, path: '/', shown: null }]);
  });

  it('answers with an error for what it cannot show, tells the pane nothing, and stops a chain', async () => {
    const other = await bash('preview /data.json && echo after');
    expect(other).toMatch(/^Error: preview: \/data\.json is not a page, a picture or an app's document/);
    expect(other).not.toContain('after');
    expect(await bash('preview /renders/nope.png')).toBe('Error: preview: no file /renders/nope.png');
    expect(seen).toEqual([]);
  });
});

describe('preview with no tab of its own (a server run, MCP)', () => {
  beforeEach(() => vi.stubGlobal('window', undefined));

  it('asks an open tab to show it, and answers as a tab would', async () => {
    const onPreviewRequested = vi.fn(async () => true);
    expect(await bash('preview /dining.scene.json', { onPreviewRequested })).toBe('Preview shows /dining.scene.json in the modeller screen, and follows each change to the file. `preview /` brings the site back.');
    expect(await bash('preview /about', { onPreviewRequested })).toBe('Preview navigated to /about');
    expect(onPreviewRequested.mock.calls).toEqual([[{ kind: 'document', path: '/dining.scene.json', folder: '/.skills/modeller/' }], [{ kind: 'page', path: '/about' }]]);
    expect(seen).toEqual([]);
  });

  it('says there is no pane when no tab took it, or none can be asked', async () => {
    const none = 'Error: preview: the preview pane is in an OSW Studio tab, and none has this project open. Open the project in OSW Studio to see it.';
    expect(await bash('preview /dining.scene.json', { onPreviewRequested: () => false })).toBe(none);
    expect(await bash('preview /')).toBe(none);
  });

  it('does not ask for what cannot be shown', async () => {
    const onPreviewRequested = vi.fn(() => true);
    expect(await bash('preview /data.json', { onPreviewRequested })).toMatch(/^Error: preview: \/data\.json is not a page/);
    expect(onPreviewRequested).not.toHaveBeenCalled();
  });
});

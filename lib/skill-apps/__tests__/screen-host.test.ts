// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { memoryVfs } from './fixtures';
import { listProjectApps, type ProjectApp } from '../registry';
import { appSelection, selectionForMessage } from '../selection';
import type { ScreenHandlers, ScreenStart } from '@/lib/sandbox/screen-sandbox';

/**
 * A screen opened on a document: it is built from the skill's folder, told which of the files it
 * read have changed (so it redraws without starting again), started again when the skill's own
 * files change, and what is selected in it is what `<app> selection` reads.
 */

interface Fake { start: ScreenStart; handlers: ScreenHandlers; sent: Array<[string, unknown]>; destroyed: boolean }
const made: Fake[] = [];
vi.mock('@/lib/sandbox/screen-sandbox', () => ({
  ScreenSandbox: class {
    sent: Array<[string, unknown]> = [];
    destroyed = false;
    constructor(public container: HTMLElement, public start: ScreenStart, public handlers: ScreenHandlers) { made.push(this as unknown as Fake); }
    send(name: string, data: unknown) { this.sent.push([name, data]); }
    destroy() { this.destroyed = true; }
  },
}));

import { openScreen, type ScreenState } from '../screen-host';

const SKILL = {
  '/.skills/notes/app.json': JSON.stringify({ name: 'notes', version: '0.1.0', command: 'notes', documents: ['**/*.note.json'], screen: 'screen/index.html' }),
  '/.skills/notes/engine.js': 'export function validate() { return []; }\nexport async function check() { return { findings: [] }; }',
  '/.skills/notes/SKILL.md': '---\nname: notes\ndescription: Notes.\n---\n',
  '/.skills/notes/screen/index.html': '<!doctype html><html><head></head><body><script type="module" src="./screen.js"></script></body></html>',
  '/.skills/notes/screen/screen.js': 'export {};',
};

let vfs: ReturnType<typeof memoryVfs>;
let app: ProjectApp;
let states: ScreenState[];
let errors: string[];

async function open(document = '/a.note.json') {
  const screen = openScreen({ vfs, projectId: 'p', app, document, container: window.document.createElement('div'), theme: 'dark', title: 'notes: /a.note.json', onState: (s) => states.push(s), onError: (e) => errors.push(e) });
  return screen;
}
const started = async (n = 1) => { await vi.waitFor(() => expect(made).toHaveLength(n)); return made[n - 1]; };
const content = (path: string, projectId = 'p') => window.dispatchEvent(new CustomEvent('fileContentChanged', { detail: { projectId, path } }));
const files = () => window.dispatchEvent(new Event('filesChanged'));
/** Longer than the time changes are gathered for. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 140));

beforeEach(async () => {
  made.length = 0;
  states = [];
  errors = [];
  vfs = memoryVfs({ ...SKILL, '/a.note.json': '{"n":1}', '/b.note.json': '{"n":2}', '/other.txt': 'x' });
  app = (await listProjectApps(vfs, 'p')).apps[0];
});
afterEach(() => vi.restoreAllMocks());

describe('opening a screen', () => {
  it('builds it from the skill folder and starts it on the document, theme and title given', async () => {
    const screen = await open();
    const fake = await started();
    expect(states).toEqual([{ status: 'loading' }]);
    expect(fake.start).toMatchObject({ document: '/a.note.json', theme: 'dark', title: 'notes: /a.note.json', entry: 0 });
    expect(fake.start.plan.modules.map((m) => m.path)).toEqual(['screen/screen.js']);
    fake.handlers.onLoaded({ ok: true });
    expect(states.at(-1)).toEqual({ status: 'ready' });
    fake.handlers.onError('boom');
    expect(errors).toEqual(['boom']);
    screen.close();
  });

  it('says why when the screen cannot be built, and starts nothing', async () => {
    vfs.files.set('/.skills/notes/screen/index.html', '<p>no script</p>');
    const screen = await open();
    await vi.waitFor(() => expect(states.at(-1)?.status).toBe('failed'));
    expect(states.at(-1)).toEqual({ status: 'failed', error: 'screen/index.html: no script. A screen needs one: <script type="module" src="./screen.js"></script>' });
    expect(made).toHaveLength(0);
    screen.close();
  });

  it('passes on a page that failed to load as a failure', async () => {
    const screen = await open();
    (await started()).handlers.onLoaded({ ok: false, error: 'x is not defined' });
    expect(states.at(-1)).toEqual({ status: 'failed', error: 'x is not defined' });
    screen.close();
  });
});

describe('what the screen may read', () => {
  it('answers ctx as the engine\'s is answered: project files, paths, and its own folder', async () => {
    const screen = await open();
    const { handlers } = await started();
    expect(await handlers.onContext('read', ['/a.note.json'])).toMatchObject({ path: '/a.note.json', text: '{"n":1}' });
    expect(await handlers.onContext('list', ['**/*.note.json'])).toEqual(['/a.note.json', '/b.note.json']);
    expect(await handlers.onContext('asset', ['screen/screen.js'])).toMatchObject({ path: '/.skills/notes/screen/screen.js', text: 'export {};' });
    await expect(handlers.onContext('read', ['/.server/secrets.json'])).rejects.toThrow('ctx.read: /.server/secrets.json is not readable by an app');
    await expect(handlers.onContext('delete', ['/a.note.json'])).rejects.toThrow('ctx.delete does not exist');
    screen.close();
  });
});

describe('a change to a file the screen read', () => {
  it('is told to the screen once the writes have settled, and only for files it read', async () => {
    const screen = await open();
    const fake = await started();
    await fake.handlers.onContext('read', ['/a.note.json']);
    await vfs.updateFile('p', '/a.note.json', '{"n":3}');
    await vfs.updateFile('p', '/other.txt', 'y');
    content('/a.note.json');
    files();
    content('/other.txt');
    files();
    expect(fake.sent).toEqual([]);
    await settle();
    expect(fake.sent).toEqual([['changed', { path: '/a.note.json' }]]);
    expect(made).toHaveLength(1);
    screen.close();
  });

  it('is told when the event names the file though its time did not move', async () => {
    const screen = await open();
    const fake = await started();
    await fake.handlers.onContext('read', ['/a.note.json']);
    content('/a.note.json');
    await settle();
    expect(fake.sent).toEqual([['changed', { path: '/a.note.json' }]]);
    screen.close();
  });

  it('is told when a file it asked for and did not find appears, and when one it read is gone', async () => {
    const screen = await open();
    const fake = await started();
    await expect(fake.handlers.onContext('read', ['/later.note.json'])).rejects.toThrow('ctx.read: no file /later.note.json');
    await fake.handlers.onContext('read', ['/b.note.json']);
    files();
    await settle();
    expect(fake.sent).toEqual([]);
    await vfs.createFile('p', '/later.note.json', '{}');
    vfs.files.delete('/b.note.json');
    files();
    await settle();
    expect(fake.sent.map(([, d]) => (d as { path: string }).path).sort()).toEqual(['/b.note.json', '/later.note.json']);
    screen.close();
  });

  it('ignores another project\'s changes', async () => {
    const screen = await open();
    const fake = await started();
    await fake.handlers.onContext('read', ['/a.note.json']);
    content('/a.note.json', 'another-project');
    await settle();
    expect(fake.sent).toEqual([]);
    screen.close();
  });

  it('starts the screen again when a file of the skill itself changes', async () => {
    const screen = await open();
    const first = await started();
    first.handlers.onLoaded({ ok: true });
    await vfs.updateFile('p', '/.skills/notes/screen/screen.js', 'export const v = 2;');
    content('/.skills/notes/screen/screen.js');
    files();
    const second = await started(2);
    expect(first.destroyed).toBe(true);
    expect(second.start.plan.modules[0].chunks).toEqual(['export const v = 2;']);
    expect(first.sent).toEqual([]);
    // The one that was replaced can no longer change what is shown.
    first.handlers.onLoaded({ ok: false, error: 'late' });
    expect(states.at(-1)).toEqual({ status: 'loading' });
    screen.close();
  });
});

describe('the selection, the document and the end', () => {
  it('keeps what the screen selected for the open document, and clears it for another', async () => {
    const screen = await open();
    const fake = await started();
    fake.handlers.onSelect(['mug', 'table.top']);
    expect(appSelection('p')).toEqual({ path: '/a.note.json', ids: ['mug', 'table.top'] });
    expect(selectionForMessage('p')).toBe('Selected in the notes screen: `mug`, `table.top` in /a.note.json (the user picked them there).');
    screen.setDocument('/b.note.json');
    expect(fake.sent).toEqual([['document', { path: '/b.note.json' }]]);
    expect(appSelection('p')).toBeNull();
    fake.handlers.onSelect(['x']);
    expect(appSelection('p')).toEqual({ path: '/b.note.json', ids: ['x'] });
    fake.handlers.onSelect([]);
    expect(appSelection('p')).toBeNull();
    screen.setDocument('/b.note.json');
    screen.setTheme('dark');
    expect(fake.sent).toHaveLength(1);
    screen.setTheme('light');
    expect(fake.sent.at(-1)).toEqual(['theme', { theme: 'light' }]);
    screen.close();
  });

  it('closes: the frame goes, the selection goes, and later changes reach nothing', async () => {
    const screen = await open();
    const fake = await started();
    await fake.handlers.onContext('read', ['/a.note.json']);
    fake.handlers.onSelect(['mug']);
    screen.close();
    expect(fake.destroyed).toBe(true);
    expect(appSelection('p')).toBeNull();
    content('/a.note.json');
    files();
    await settle();
    expect(fake.sent).toEqual([]);
    fake.handlers.onSelect(['late']);
    fake.handlers.onLoaded({ ok: true });
    expect(appSelection('p')).toBeNull();
    expect(states).toEqual([{ status: 'loading' }]);
  });
});

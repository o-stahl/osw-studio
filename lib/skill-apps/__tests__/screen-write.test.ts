// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { memoryVfs } from './fixtures';
import { listProjectApps, type ProjectApp } from '../registry';
import type { ScreenHandlers, ScreenStart } from '@/lib/sandbox/screen-sandbox';

/**
 * The person's edits in an app's screen, saved as they are made (`ctx.write`). Each is checked
 * first; the first of a burst records a checkpoint; the host keeps undo and redo per document and
 * clears them when anyone else changes the file; the labels go to the agent with the next message;
 * while an agent run works nothing is written. `ctx.export` hands the person a file.
 */

interface Fake { start: ScreenStart; handlers: ScreenHandlers; sent: Array<[string, unknown]> }
const made: Fake[] = [];
vi.mock('@/lib/sandbox/screen-sandbox', () => ({
  ScreenSandbox: class {
    sent: Array<[string, unknown]> = [];
    constructor(public container: HTMLElement, public start: ScreenStart, public handlers: ScreenHandlers) { made.push(this as unknown as Fake); }
    send(name: string, data: unknown) { this.sent.push([name, data]); }
    destroy() {}
  },
}));
// The engine runs here: a note that holds "BROKEN" does not load; `export` makes a file.
const verbOptions: Array<Record<string, unknown>> = [];
/** When set, the next check waits for `release`, having called `entered`. */
let validateGate: { entered: () => void; release: Promise<void> } | null = null;
vi.mock('@/lib/skill-apps/engine-host', () => ({
  callEngine: async (_vfs: unknown, _p: string, _app: unknown, call: { fn: string; verb?: string; args: Array<Record<string, unknown>> }) => {
    if (call.fn === 'validate' && validateGate) {
      const gate = validateGate;
      validateGate = null;
      gate.entered();
      await gate.release;
    }
    if (call.fn === 'validate') return { ok: true, value: String((call.args[0] as { text: string }).text).includes('BROKEN') ? [{ line: 1, text: 'BROKEN is not a note' }] : [], reads: [] };
    if (call.fn === 'verb' && call.verb === 'export') {
      const r = call.args[0] as { type: string; target: string | null; options: Record<string, unknown> };
      verbOptions.push(r.options);
      return { ok: true, value: { file: { type: r.type, bytes: new Uint8Array([1, 2, 3]) }, caption: `notes ${r.target ?? 'all'}` }, reads: [] };
    }
    return { ok: true, value: { findings: [] }, reads: [] };
  },
}));
const checkpoints: Array<{ description: string; label: unknown }> = [];
vi.mock('@/lib/vfs/checkpoint', () => ({
  checkpointManager: { createCheckpoint: async (_p: string, description: string, o: { label: unknown }) => { checkpoints.push({ description, label: o.label }); return { id: 'cp' }; } },
}));

import { openScreen, type History, type SaveState } from '../screen-host';
import { forgetPersonEdits, markPersonEditsSent, personEditsForMessage } from '../person-edits';
import { forgetStates } from '../checks';

const SKILL = {
  '/.skills/notes/app.json': JSON.stringify({ name: 'notes', version: '0.1.0', command: 'notes', documents: ['**/*.note.json'], screen: 'screen/index.html', verbs: { export: { summary: 'x', out: 'required' }, show: { summary: 'y' } } }),
  '/.skills/notes/engine.js': 'export function validate() { return []; }',
  '/.skills/notes/SKILL.md': '---\nname: notes\ndescription: Notes.\n---\n',
  '/.skills/notes/screen/index.html': '<!doctype html><html><head></head><body><script type="module" src="./screen.js"></script></body></html>',
  '/.skills/notes/screen/screen.js': 'export {};',
};

let vfs: ReturnType<typeof memoryVfs>;
let app: ProjectApp;
let saves: SaveState[];
let histories: History[];
let downloads: Array<[string, number[], string]>;
const content = (path: string) => window.dispatchEvent(new CustomEvent('fileContentChanged', { detail: { projectId: 'p', path } }));
const settle = () => new Promise((resolve) => setTimeout(resolve, 140));

async function open(busy = false) {
  const screen = openScreen({
    vfs, projectId: 'p', app, document: '/a.note.json', container: window.document.createElement('div'), theme: 'light', title: 't',
    onState: () => {}, busy, onSave: (s) => saves.push(s), onHistory: (h) => histories.push(h),
    download: (name, bytes, type) => downloads.push([name, [...bytes], type]),
  });
  await vi.waitFor(() => expect(made).toHaveLength(1));
  const ctx = (op: string, ...args: unknown[]) => made[0].handlers.onContext(op, args) as Promise<Record<string, unknown>>;
  const read = async (path = '/a.note.json') => (await ctx('read', path)) as { text: string; version: number };
  return { screen, ctx, read, fake: made[0] };
}
/** The whole file, as the screen would write it after an edit. */
const text = (path = '/a.note.json') => vfs.files.get(path) as string;

beforeEach(async () => {
  made.length = 0;
  saves = [];
  histories = [];
  downloads = [];
  checkpoints.length = 0;
  forgetStates();
  forgetPersonEdits('p');
  vfs = memoryVfs({ ...SKILL, '/a.note.json': '{"n":1}', '/b.note.json': '{"n":2}', '/other.txt': 'x' });
  app = (await listProjectApps(vfs, 'p')).apps[0];
});

describe('a write from the screen', () => {
  it('is saved, answers the new version, and says so', async () => {
    const { ctx, read } = await open();
    const { version } = await read();
    const answer = await ctx('write', '/a.note.json', '{"n":5}', { base: version, label: 'set n to 5' });
    expect(text()).toBe('{"n":5}');
    expect(answer.version).toBe((await read()).version);
    expect(saves).toEqual([{ state: 'saving' }, { state: 'saved' }]);
  });

  it.each([
    ['an agent run is working', { busy: true }, '{"n":5}', 'an agent run is working on this project; edits can be made again when it ends'],
    ['the file changed since the screen read it', { stale: true }, '{"n":5}', '/a.note.json changed since the screen read it; read it again and redo the edit'],
    ['the edit would stop the document loading', {}, '{"n":"BROKEN"}', 'the edit would stop /a.note.json loading: line 1, BROKEN is not a note'],
    ['the file is not the app\'s', { path: '/other.txt' }, 'y', '/other.txt is not a notes document; a screen writes only its own app\'s documents'],
    ['the file is too large', {}, 'x'.repeat(2 * 1024 * 1024 + 1), 'the document would be 2097153 characters; a screen writes at most 2097152'],
  ])('is refused when %s, with the reason, and the file is as it was', async (_what, how: { busy?: boolean; stale?: boolean; path?: string }, next, reason) => {
    const { ctx, read } = await open(how.busy);
    const { version } = await read();
    if (how.stale) await vfs.updateFile('p', '/a.note.json', '{"n":9}');
    const before = text(how.path);
    await expect(ctx('write', how.path ?? '/a.note.json', next, { base: version, label: 'x' })).rejects.toThrow(reason);
    expect(text(how.path)).toBe(before);
    expect(saves.at(-1)).toEqual({ state: 'failed', error: reason });
    expect(checkpoints).toEqual([]);
    expect(personEditsForMessage('p')).toBeNull();
  });

  it('is refused when a run starts while the edit is being checked, and the file is as it was', async () => {
    const { ctx, read, screen } = await open();
    const { version } = await read();
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      validateGate = { entered: resolve, release: new Promise<void>((r) => { release = r; }) };
    });
    const writing = ctx('write', '/a.note.json', '{"n":5}', { base: version, label: 'x' });
    await entered;
    screen.setBusy(true);
    release();
    await expect(writing).rejects.toThrow('an agent run started; the edit was not saved');
    expect(text()).toBe('{"n":1}');
    expect(checkpoints).toEqual([]);
    expect(personEditsForMessage('p')).toBeNull();
  });

  it('needs the version it was based on', async () => {
    const { ctx } = await open();
    await expect(ctx('write', '/a.note.json', '{"n":5}', {})).rejects.toThrow('ctx.write needs { base }');
  });

  it('records one checkpoint for a burst of edits, and another after a run or someone else\'s change', async () => {
    const { ctx, read, screen } = await open();
    for (const n of [2, 3, 4]) await ctx('write', '/a.note.json', `{"n":${n}}`, { base: (await read()).version, label: `n ${n}` });
    expect(checkpoints).toEqual([{ description: 'Before your edits in notes', label: { key: 'beforeScreenEdits', values: { app: 'notes' } } }]);
    screen.setBusy(true);
    screen.setBusy(false);
    await ctx('write', '/a.note.json', '{"n":5}', { base: (await read()).version, label: 'n 5' });
    expect(checkpoints).toHaveLength(2);
    await vfs.updateFile('p', '/a.note.json', '{"n":6}');
    content('/a.note.json');
    await settle();
    await ctx('write', '/a.note.json', '{"n":7}', { base: (await read()).version, label: 'n 7' });
    expect(checkpoints).toHaveLength(3);
  });

  it('goes one at a time: a second write based on the first\'s version is not refused as stale', async () => {
    const { ctx, read } = await open();
    const first = ctx('write', '/a.note.json', '{"n":2}', { base: (await read()).version, label: 'a' });
    const { version } = await first;
    await ctx('write', '/a.note.json', '{"n":3}', { base: version, label: 'b' });
    expect(text()).toBe('{"n":3}');
  });
});

describe('undo and redo', () => {
  it('put back the exact text, in order, and say what they would do', async () => {
    const { ctx, read, screen, fake } = await open();
    const original = text();
    await ctx('write', '/a.note.json', '{"n":2}', { base: (await read()).version, label: 'moved armchair' });
    await ctx('write', '/a.note.json', '{"n":3}', { base: (await read()).version, label: 'duplicated chair as chair-2' });
    expect(histories.at(-1)).toEqual({ undo: 'duplicated chair as chair-2', redo: null });
    await screen.undo();
    expect(text()).toBe('{"n":2}');
    expect(histories.at(-1)).toEqual({ undo: 'moved armchair', redo: 'duplicated chair as chair-2' });
    await screen.undo();
    expect(text()).toBe(original);
    await screen.undo();
    expect(text()).toBe(original);
    await screen.redo();
    expect(text()).toBe('{"n":2}');
    // The screen is told, so it redraws: the undo was not its own edit.
    content('/a.note.json');
    await settle();
    expect(fake.sent.filter(([n]) => n === 'changed')).toEqual([['changed', { path: '/a.note.json' }]]);
  });

  it('a new edit drops what could be redone', async () => {
    const { ctx, read, screen } = await open();
    await ctx('write', '/a.note.json', '{"n":2}', { base: (await read()).version, label: 'a' });
    await screen.undo();
    expect(histories.at(-1)?.redo).toBe('a');
    await ctx('write', '/a.note.json', '{"n":3}', { base: (await read()).version, label: 'b' });
    expect(histories.at(-1)).toEqual({ undo: 'b', redo: null });
  });

  it('come from the keyboard in the screen as well', async () => {
    const { ctx, read, fake } = await open();
    await ctx('write', '/a.note.json', '{"n":2}', { base: (await read()).version, label: 'a' });
    fake.handlers.onKey?.('undo');
    await vi.waitFor(() => expect(text()).toBe('{"n":1}'));
    fake.handlers.onKey?.('redo');
    await vi.waitFor(() => expect(text()).toBe('{"n":2}'));
  });

  it('are cleared when someone else changes the file, and the strip is told', async () => {
    const { ctx, read, screen, fake } = await open();
    await ctx('write', '/a.note.json', '{"n":2}', { base: (await read()).version, label: 'a' });
    content('/a.note.json');
    await settle();
    expect(fake.sent.filter(([n]) => n === 'changed')).toEqual([]);
    await vfs.updateFile('p', '/a.note.json', '{"n":"agent"}');
    content('/a.note.json');
    await settle();
    expect(histories.at(-1)).toEqual({ undo: null, redo: null, cleared: true });
    expect(fake.sent.filter(([n]) => n === 'changed')).toEqual([['changed', { path: '/a.note.json' }]]);
    await screen.undo();
    expect(text()).toBe('{"n":"agent"}');
  });

  it('do not undo over a change from elsewhere that the host has not yet noticed', async () => {
    const { ctx, read, screen } = await open();
    await ctx('write', '/a.note.json', '{"n":2}', { base: (await read()).version, label: 'a' });
    // The agent writes, and the person presses Undo before the change is announced.
    await vfs.updateFile('p', '/a.note.json', '{"n":"agent"}');
    await screen.undo();
    expect(text()).toBe('{"n":"agent"}');
    expect(saves.at(-1)).toEqual({ state: 'failed', error: '/a.note.json changed since that edit' });
  });

  it('keep the last 100 edits: the oldest beyond that can no longer be undone', async () => {
    const { ctx, read, screen } = await open();
    for (let n = 2; n <= 102; n++) await ctx('write', '/a.note.json', `{"n":${n}}`, { base: (await read()).version, label: `n ${n}` });
    for (let i = 0; i < 100; i++) await screen.undo();
    expect(text()).toBe('{"n":2}');
    expect(histories.at(-1)?.undo).toBeNull();
    await screen.undo();
    expect(text()).toBe('{"n":2}');
  });

  it('are refused while a run works', async () => {
    const { ctx, read, screen } = await open();
    await ctx('write', '/a.note.json', '{"n":2}', { base: (await read()).version, label: 'a' });
    screen.setBusy(true);
    await screen.undo();
    expect(text()).toBe('{"n":2}');
    expect(saves.at(-1)).toEqual({ state: 'failed', error: 'an agent run is working on this project; edits can be made again when it ends' });
  });
});

describe('busy', () => {
  it('is given to the screen at the start and when it changes, once each time', async () => {
    const { screen, fake } = await open(true);
    expect(fake.start.busy).toBe(true);
    screen.setBusy(true);
    screen.setBusy(false);
    screen.setBusy(false);
    expect(fake.sent).toEqual([['busy', { busy: false }]]);
  });
});

describe('what the agent is told', () => {
  it('names the edits the person made, undo included, and is spent once sent', async () => {
    const { ctx, read, screen } = await open();
    await ctx('write', '/a.note.json', '{"n":2}', { base: (await read()).version, label: 'moved armchair' });
    await ctx('write', '/a.note.json', '{"n":3}', { base: (await read()).version, label: '' });
    await screen.undo();
    const line = personEditsForMessage('p')!;
    expect(line).toBe('Since your last turn the user edited /a.note.json in the notes screen: moved armchair, undid edit, and 1 more edit.');
    markPersonEditsSent('p', line);
    expect(personEditsForMessage('p')).toBeNull();
  });
});

describe('export', () => {
  it('runs a verb that makes a file and hands the person the file, named after the document, with its type\'s extension', async () => {
    const { ctx } = await open();
    expect(await ctx('export', { verb: 'export', type: 'model/stl', target: 'leg' })).toEqual({ name: 'a-leg.stl', bytes: 3 });
    expect(await ctx('export', { verb: 'export', type: 'model/gltf-binary', name: 'room' })).toEqual({ name: 'room.glb', bytes: 3 });
    expect(await ctx('export', { verb: 'export', type: 'model/gltf-binary', name: 'setup.exe' })).toEqual({ name: 'setup.glb', bytes: 3 });
    expect(downloads).toEqual([['a-leg.stl', [1, 2, 3], 'model/stl'], ['room.glb', [1, 2, 3], 'model/gltf-binary'], ['setup.glb', [1, 2, 3], 'model/gltf-binary']]);
    expect(text()).toBe('{"n":1}');
  });

  it('drops the characters a file name cannot hold from the name a screen gives', async () => {
    const { ctx } = await open();
    expect(await ctx('export', { verb: 'export', type: 'model/stl', name: 'a/b:c*?' })).toEqual({ name: 'abc.stl', bytes: 3 });
    expect(downloads.map(([name]) => name)).toEqual(['abc.stl']);
  });

  it('passes the verb the options a screen gives, as the command line would, and drops the rest', async () => {
    verbOptions.length = 0;
    const { ctx } = await open();
    await ctx('export', { verb: 'export', type: 'image/png', options: { view: 'top', width: 1920, transparent: true, out: '/x.png', 'Bad Key': 1, long: 'x'.repeat(65), nested: { a: 1 } } });
    await ctx('export', { verb: 'export', type: 'image/png' });
    expect(verbOptions).toEqual([{ view: 'top', width: 1920, transparent: true }, {}]);
  });

  it('refuses a verb that makes no file, and a type it does not know', async () => {
    const { ctx } = await open();
    await expect(ctx('export', { verb: 'show', type: 'model/stl' })).rejects.toThrow("ctx.export: `show` is not one of notes's verbs that make a file (export)");
    await expect(ctx('export', { verb: 'export', type: 'text/x-unknown' })).rejects.toThrow('give the media type of the file');
    expect(downloads).toEqual([]);
  });
});

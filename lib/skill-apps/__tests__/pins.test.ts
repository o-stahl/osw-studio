// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import path from 'path';
import JSZip from 'jszip';

vi.mock('@/lib/utils', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// The engine runs in a sandboxed frame in a browser; here `check` runs the module directly.
vi.mock('@/lib/skill-apps/engine-host', () => ({
  callEngine: async (vfs: { readFile: (p: string, f: string) => Promise<{ content: unknown }> }, projectId: string, app: { folder: string; manifest: { engine: string } }, call: { fn: string; verb?: string; args: unknown[] }) => {
    // Loaded from the folder as the project shows it, so a pinned skill runs from the VFS overlay.
    const engine = await engineOf(vfs as never, projectId, app.folder, app.manifest.engine);
    if (call.fn === 'validate') return { ok: true, value: engine.validate(call.args[0]), reads: [] };
    if (call.fn === 'check') return { ok: true, value: await engine.check(call.args[0]), reads: [] };
    return { ok: true, value: await engine.verbs[call.verb!](call.args[0]), reads: [] };
  },
  forgetEngine: () => {},
}));

import { vfs } from '@/lib/vfs';
import { vfsShell } from '@/lib/vfs/cli-shell';
import { commandLineWrites, writeTargets } from '@/lib/llm/write-scope';
import { parseBashCommand } from '@/lib/llm/tool-registry';
import { parseAppManifest } from '../manifest';
import { skeletonFiles } from '../skeleton';

const LIBRARY = path.resolve(__dirname, '../../../public/skill-apps');

/**
 * Imports an engine from its folder's text files, written to a fresh folder under the repo's
 * ignored `.cache/`, where Vite serves files (it serves none from the system's temporary folder).
 */
const madeDirs: string[] = [];
afterAll(() => {
  for (const dir of madeDirs) rmSync(dir, { recursive: true, force: true });
});
/** What an engine module exports, as the tests call it. */
interface EngineModule {
  validate(doc: unknown): unknown;
  check(doc: unknown): Promise<unknown>;
  verbs: Record<string, (request: unknown) => Promise<unknown>>;
}
async function importFolder(files: Record<string, string>, entry: string): Promise<EngineModule> {
  const root = path.resolve(__dirname, '../../../.cache');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(path.join(root, 'skill-engine-'));
  madeDirs.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
  return import(/* @vite-ignore */ path.join(dir, entry));
}

/** The engine of the skill folder `folder` as the project shows it. */
async function engineOf(store: typeof vfs, projectId: string, folder: string, entry: string) {
  const files: Record<string, string> = {};
  for (const p of [...(await store.listFilePaths(projectId)), ...store.pinnedSkillPaths(projectId)]) {
    if (!p.startsWith(folder) || !/\.(?:js|json)$/.test(p) || p.endsWith('lib/three.js')) continue;
    const content = (await store.readFile(projectId, p)).content;
    if (typeof content === 'string') files[p.slice(folder.length)] = content;
  }
  return importFolder(files, entry);
}
const libraryFile = (rel: string) => readFileSync(path.join(LIBRARY, rel));

globalThis.indexedDB = new IDBFactory();

/** The app's static files, as the server serves `/skill-apps/…`. */
const fetched: string[] = [];
beforeAll(() => {
  globalThis.fetch = (async (input: string | URL) => {
    const url = new URL(String(input), 'http://localhost');
    fetched.push(url.pathname);
    const file = path.join(LIBRARY, url.pathname.replace(/^\/skill-apps\//, ''));
    if (!url.pathname.startsWith('/skill-apps/') || !existsSync(file)) return new Response('not found', { status: 404 });
    return new Response(readFileSync(file));
  }) as typeof fetch;
});

let seq = 0;
async function project(files: Record<string, string> = {}): Promise<string> {
  await vfs.init();
  const p = await vfs.createProject('pins', 'fixture', `p-pins-${++seq}`);
  await vfs.createFile(p.id, '/index.html', '<h1>Hi</h1>', { silent: true });
  for (const [f, content] of Object.entries(files)) await vfs.createFile(p.id, f, content, { silent: true });
  return p.id;
}
const sh = async (id: string, line: string) => {
  const r = await vfsShell.execute(id, parseBashCommand(line));
  return { out: r.stdout ?? '', err: r.stderr ?? '', ok: r.success };
};
const stored = async (id: string) => (await vfs.listFilePaths(id)).sort();
const DINING = readFileSync(path.join(LIBRARY, 'modeller/examples/dining.scene.json'), 'utf8');

describe('the built-in library', () => {
  it('lists every folder in public/skill-apps with its files, the version in its app.json, and its description', () => {
    const index = JSON.parse(readFileSync(path.join(LIBRARY, 'index.json'), 'utf8'));
    const folders = readdirSync(LIBRARY).filter((n) => statSync(path.join(LIBRARY, n)).isDirectory()).sort();
    expect(Object.keys(index).sort()).toEqual(folders);
    for (const name of folders) {
      const files: string[] = [];
      const walk = (dir: string, rel: string) => {
        for (const n of readdirSync(dir)) {
          if (statSync(path.join(dir, n)).isDirectory()) walk(path.join(dir, n), `${rel}${n}/`);
          else files.push(`${rel}${n}`);
        }
      };
      walk(path.join(LIBRARY, name), '');
      expect(index[name].files, name).toEqual(files.sort());
      const app = path.join(LIBRARY, name, 'app.json');
      if (existsSync(app)) expect(index[name].version, name).toBe(JSON.parse(readFileSync(app, 'utf8')).version);
      const description = /^description:\s*(.+)$/m.exec(readFileSync(path.join(LIBRARY, name, 'SKILL.md'), 'utf8'))?.[1].trim();
      expect(index[name].description, name).toBe(description);
    }
  });
});

describe('a pinned skill', () => {
  it('is added by its name, shown at /.skills/<name>/ from the library, and never stored', async () => {
    const id = await project({ '/room.scene.json': DINING });
    const added = await sh(id, 'skill add modeller');
    expect(added.ok, added.err).toBe(true);
    expect(added.out.split('\n')).toEqual([
      'Added modeller 0.1.0: pinned in /.skills.json, its files at /.skills/modeller/ (read-only).',
      'Read /.skills/modeller/SKILL.md; `modeller --help` lists its commands.',
      'Its documents here: /room.scene.json.',
    ]);
    expect((await sh(id, 'cat /.skills.json')).out).toBe('{\n  "modeller": "0.1.0"\n}\n');
    expect((await sh(id, 'head -n 2 /.skills/modeller/SKILL.md')).out).toBe('---\nname: modeller');
    expect((await sh(id, 'ls /.skills/modeller')).out.split('\n').sort()).toEqual(['app.json', 'edit.js', 'engine.js', 'examples/', 'geometry.js', 'jsonc.js', 'lib/', 'render.js', 'scene.js', 'screen/', 'SKILL.md'].map((f) => `/.skills/modeller/${f}`).sort());
    expect(await stored(id)).toEqual(['/.skills.json', '/index.html', '/room.scene.json']);
    const bytes = (await vfs.readFile(id, '/.skills/modeller/lib/three.js')).content;
    expect(bytes).toBe(libraryFile('modeller/lib/three.js').toString('utf8'));
  });

  it('runs its command from the library', async () => {
    const id = await project({ '/room.scene.json': DINING });
    expect((await sh(id, 'modeller check')).err).toMatch(/command not found|not found/i);
    await sh(id, 'skill add modeller');
    const check = await sh(id, 'modeller check');
    expect(check.out).toBe('/room.scene.json: no problems; checked 5 objects, 5 parts');
  });

  it('cannot be changed, and says how to change it', async () => {
    const id = await project();
    await sh(id, 'skill add modeller');
    const refusal = 'is the built-in skill modeller, pinned in /.skills.json and read-only. To change it, copy it into the project with: skill eject modeller';
    for (const line of [
      'echo x > /.skills/modeller/notes.md',
      'echo x >> /.skills/modeller/SKILL.md',
      'sed -i "s/Modeller/Mod/" /.skills/modeller/SKILL.md',
      'rm /.skills/modeller/SKILL.md',
      'mv /.skills/modeller/SKILL.md /SKILL.md',
      'mkdir -p /.skills/modeller/more',
      'cp /index.html /.skills/modeller/index.html',
    ]) {
      const r = await sh(id, line);
      expect(r.ok, line).toBe(false);
      expect(r.err + r.out, line).toContain(refusal);
    }
    expect((await sh(id, 'head -n 2 /.skills/modeller/SKILL.md')).out).toBe('---\nname: modeller');
    expect(await stored(id)).toEqual(['/.skills.json', '/index.html']);
  });

  it('cp to the top of /.skills/ says why it cannot, not that a folder needs -r', async () => {
    const id = await project();
    const r = await sh(id, 'cp /index.html /.skills/notes.md');
    expect(r.ok).toBe(false);
    expect(r.err).toContain('files at the top of /.skills/ are the skills set up in Settings');
  });

  it('is left out of a search of the project, and searched when the search starts in its folder', async () => {
    const id = await project({ '/room.scene.json': DINING });
    await sh(id, 'skill add modeller');
    expect((await sh(id, 'rg -l "scene/1" /')).out).toBe('/room.scene.json');
    expect((await sh(id, 'grep -rl "scene/1" /')).out).toBe('/room.scene.json');
    expect((await sh(id, 'rg -l "scene/1" /.skills/modeller')).out.split('\n')).toContain('/.skills/modeller/SKILL.md');
    expect((await sh(id, 'find / -name "*.js"')).out).toBe('');
    expect((await sh(id, 'find /.skills/modeller -name "engine.js"')).out).toBe('/.skills/modeller/engine.js');
    expect((await sh(id, 'cat /.skills/modeller/engine.js | head -n 1')).out).toMatch(/^\/\/ The modeller's engine/);
  });

  it('is removed by its name: the pin goes, and the documents stay', async () => {
    const id = await project({ '/room.scene.json': DINING });
    await sh(id, 'skill add modeller');
    const removed = await sh(id, 'skill remove modeller');
    expect(removed.out).toBe('Removed modeller from /.skills.json.\n`modeller` is no longer a command here. Its 1 document stays as it is.');
    expect(await stored(id)).toEqual(['/index.html', '/room.scene.json']);
    expect((await sh(id, 'cat /.skills/modeller/SKILL.md')).ok).toBe(false);
    expect((await sh(id, 'skill remove modeller')).err).toBe('skill remove: `modeller` is not in this project. skill list shows what is.');
  });

  it('gives way to a local folder of the same name', async () => {
    const id = await project({ '/.skills.json': '{ "modeller": "0.1.0" }', '/.skills/modeller/SKILL.md': '---\nname: modeller\ndescription: my own\n---\n' });
    expect((await sh(id, 'cat /.skills/modeller/SKILL.md')).out).toContain('description: my own');
    expect((await sh(id, 'ls /.skills/modeller')).out).toBe('/.skills/modeller/SKILL.md');
    expect((await sh(id, 'skill add modeller')).err).toMatch(/already in the project as a local skill/);
    expect((await sh(id, 'skill list')).out).toContain('- modeller, in the project at /.skills/modeller/ (wins over its pin, 0.1.0): instructions only. my own');
  });

  it('says when a project pins a version newer than this OSW Studio has, or a skill it does not have', async () => {
    const id = await project({ '/.skills.json': '{ "modeller": "9.0.0", "sheets": "0.3.2" }' });
    const list = await sh(id, 'skill list');
    expect(list.ok).toBe(false);
    expect(list.out).toContain('Problems:\n- made with modeller 9.0.0; this OSW Studio has 0.1.0\n- /.skills.json pins `sheets`, which this OSW Studio does not have; it has `modeller`, `skill-authoring`');
    // The newer pin still shows the version there is.
    expect((await sh(id, 'head -n 2 /.skills/modeller/SKILL.md')).out).toBe('---\nname: modeller');
  });

  it('updates an older pin to the version there is', async () => {
    const id = await project({ '/.skills.json': '{ "modeller": "0.0.9" }' });
    expect((await sh(id, 'skill add modeller')).out.split('\n')[0]).toBe('Updated modeller from 0.0.9 to 0.1.0 in /.skills.json.');
    expect((await sh(id, 'skill add modeller')).out.split('\n')[0]).toBe('modeller 0.1.0 is already added.');
  });

  it('says what is wrong with a /.skills.json that cannot be read', async () => {
    const id = await project({ '/.skills.json': '{ "modeller": 1 }' });
    expect((await sh(id, 'skill add modeller')).err).toBe('skill add: /.skills.json: "modeller": 1 is not a skill name and a version such as "0.1.0"');
  });
});

describe('skill list', () => {
  it('lists what the project has and what can be added', async () => {
    const id = await project();
    expect((await sh(id, 'skill')).out).toBe([
      'No skills in this project.',
      '',
      'Built in, not added:',
      `- modeller 0.1.0: ${/^description: (.+)$/m.exec(libraryFile('modeller/SKILL.md').toString())![1]}`,
      `- skill-authoring 0.1.0: ${/^description: (.+)$/m.exec(libraryFile('skill-authoring/SKILL.md').toString())![1]}`,
      'Add one with: skill add <name>',
    ].join('\n'));
    await sh(id, 'skill add modeller');
    const list = (await sh(id, 'skill list')).out.split('\n');
    expect(list[0]).toBe('In this project:');
    expect(list[1]).toMatch(/^- modeller 0\.1\.0, built in, pinned in \/\.skills\.json: the `modeller` command, for \*\*\/\*\.scene\.json\. 3D scenes as data/);
    expect(list).toContain('- skill-authoring 0.1.0: How to write a skill app, a tool you and the person use through a shell command and a document file. Read it before making or changing one.');
  });
});

describe('skill eject', () => {
  it('copies a pinned skill into the project, byte for byte, and removes its pin', async () => {
    const id = await project();
    await sh(id, 'skill add modeller');
    const ejected = await sh(id, 'skill eject modeller');
    expect(ejected.ok, ejected.err).toBe(true);
    expect(ejected.out.split('\n')[0]).toMatch(/^Copied modeller 0\.1\.0 into the project at \/\.skills\/modeller\/ \(14 files, \d+ KB\) and removed its pin\./);
    expect(await stored(id)).toEqual(['/index.html', ...JSON.parse(libraryFile('index.json').toString()).modeller.files.map((f: string) => `/.skills/modeller/${f}`)].sort());
    expect((await vfs.readFile(id, '/.skills/modeller/lib/three.js')).content).toBe(libraryFile('modeller/lib/three.js').toString('utf8'));
    expect((await sh(id, 'echo "# mine" >> /.skills/modeller/SKILL.md')).ok).toBe(true);
    expect((await sh(id, 'skill eject modeller')).err).toBe('skill eject: /.skills/modeller/ is already in the project, to change as it is.');
  });
});

describe('skill new', () => {
  it('makes a skill app that loads and works as it stands', async () => {
    const id = await project();
    const made = await sh(id, 'skill new notes');
    expect(made.ok, made.err).toBe(true);
    expect(made.out.split('\n')[0]).toBe('Made /.skills/notes/: SKILL.md, app.json, engine.js, jsonc.js, screen/index.html, screen/screen.js, examples/example.notes.json. It works as it is: documents are *.notes.json files, and `notes check` finds empty and repeated items.');
    expect(made.out).toContain('How to write one well: skill add skill-authoring, then read /.skills/skill-authoring/SKILL.md');
    const tried = await sh(id, 'cp /.skills/notes/examples/example.notes.json /.work/example.notes.json && notes check /.work/example.notes.json');
    expect(tried.out).toBe('/.work/example.notes.json: no problems; checked 2 items');
  });

  it('refuses a name that is a command already, or a built-in skill', async () => {
    const id = await project();
    expect((await sh(id, 'skill new ls')).err).toBe('skill new: `ls` is a built-in command, and a skill app\'s command is its name; choose another');
    expect((await sh(id, 'skill new modeller')).err).toBe('skill new: `modeller` is a built-in skill. skill add modeller uses it; skill eject modeller copies it here to change.');
    expect((await sh(id, 'skill new Notes')).err).toBe('skill new: `Notes` is not a skill name; names are lowercase letters, digits and -');
  });

  it('writes an engine whose validate, check and show do what its SKILL.md says', async () => {
    const files = skeletonFiles('notes', libraryFile('skill-authoring/jsonc.js').toString('utf8'));
    expect(parseAppManifest(files['app.json'], 'notes')).toMatchObject({ ok: true, manifest: { command: 'notes', documents: ['**/*.notes.json'] } });
    const engine = await importFolder(files, 'engine.js');
    const doc = (text: string) => ({ path: '/a.notes.json', text });

    expect(engine.validate(doc(files['examples/example.notes.json']))).toEqual([]);
    expect(engine.validate(doc('{ "format": "notes/1", "items": [\n  { "id": "a", "text": "x" },\n  { "id": "a", "text": "y" }, // again\n] }'))).toEqual([{ line: 3, text: 'the id `a` is used twice (first on line 2)' }]);
    expect(engine.validate(doc('{ "format": "notes/1",\n  "items": [ }'))).toEqual([{ line: 2, text: 'expected a value, found `}`' }]);
    expect(engine.validate(doc('{ "items": [] }'))).toEqual([{ line: 1, text: '"format" is "notes/1"' }]);
    expect(engine.validate(doc('{ "format": "notes/1", "items": [\n  { "id": "a", "txt": "x" }\n] }'))).toEqual([
      { line: 2, text: 'unknown key "txt"; an item has "id" and "text"' },
      { line: 2, text: '`a`: "text" is a string' },
    ]);

    const checked = await engine.check(doc('{ "format": "notes/1", "items": [{ "id": "a", "text": "Milk" }, { "id": "b", "text": " " }, { "id": "c", "text": "milk" }] }'));
    expect(checked).toEqual({
      summary: '3 items',
      findings: [
        { id: 'b', level: 'problem', code: 'empty', text: 'has no text', hint: 'Give it a "text", or remove it.' },
        { id: 'c', level: 'note', code: 'repeated', text: 'has the same text as `a`' },
      ],
    });
    expect(await engine.verbs.show({ doc: doc(files['examples/example.notes.json']), target: null })).toEqual({ lines: ['first        The first item', 'second       The second item'] });
    expect(await engine.verbs.show({ doc: doc(files['examples/example.notes.json']), target: 'x' })).toEqual({ error: 'no item `x`; items: `first`, `second`' });
  });
});

describe('the screen `skill new` writes', () => {
  const files = () => skeletonFiles('notes', libraryFile('skill-authoring/jsonc.js').toString('utf8'));
  const EXAMPLE = '/a.notes.json';

  /** The screen's script run here, on a page that holds its markup, with a `ctx` that serves `docs`. */
  async function run(docs: Record<string, string>) {
    const made = files();
    const { buildScreen } = await import('../screen');
    const parsed = parseAppManifest(made['app.json'], 'notes');
    if (!parsed.ok) throw new Error(parsed.error);
    const built = await buildScreen(new Map(Object.entries(made).map(([p, content]) => [p, { content, updatedAt: new Date(1), size: content.length }])), parsed.manifest);
    if (!built.ok) throw new Error(built.error);
    document.body.innerHTML = built.screen.page.body;
    const listeners: Record<string, Array<(data: unknown) => void>> = {};
    const selected: string[][] = [];
    const writes: Array<{ path: string; text: string; base: number; label: string }> = [];
    let version = 1;
    const ctx = {
      document: EXAMPLE,
      read: async (p: string) => { if (!(p in docs)) throw new Error(`ctx.read: no file ${p}`); return { path: p, text: docs[p], version }; },
      write: async (p: string, text: string, o: { base: number; label: string }) => { writes.push({ path: p, text, ...o }); docs[p] = text; version++; return { version }; },
      on: (name: string, fn: (data: unknown) => void) => { (listeners[name] ??= []).push(fn); },
      select: (ids: string[]) => { selected.push(ids); },
    };
    (globalThis as unknown as { ctx: unknown }).ctx = ctx;
    await importFolder(made, 'screen/screen.js');
    const emit = async (name: string, data: unknown) => { for (const fn of listeners[name] ?? []) fn(data); await new Promise((r) => setTimeout(r, 20)); };
    const rows = () => [...document.querySelectorAll('#items li')].map((li) => li.textContent);
    return { ctx, docs, selected, writes, emit, rows, status: () => document.getElementById('status')!.textContent, built: built.screen };
  }

  it('is a page with one module script, built with the engine it imports', async () => {
    const { built } = await run({ [EXAMPLE]: files()['examples/example.notes.json'] });
    expect(built.plan.modules.map((m) => m.path)).toEqual(['jsonc.js', 'engine.js', 'screen/screen.js']);
    expect(built.page.head).toContain('<style>');
  });

  it('lists the document, says what the check found, redraws on a change and reports a selection', async () => {
    const s = await run({ [EXAMPLE]: files()['examples/example.notes.json'] });
    expect(s.rows()).toEqual(['first        The first item', 'second       The second item']);
    expect(s.status()).toBe('No problems; checked 2 items');

    s.docs[EXAMPLE] = '{ "format": "notes/1", "items": [{ "id": "a", "text": "Milk" }, { "id": "b", "text": " " }] }';
    await s.emit('changed', { path: '/other.notes.json' });
    expect(s.rows()).toHaveLength(2);
    expect(s.status()).toBe('No problems; checked 2 items');
    await s.emit('changed', { path: EXAMPLE });
    expect(s.rows()).toEqual(['a            Milk', 'b             has no text Give it a "text", or remove it.']);
    expect(s.status()).toBe('1 to look at');

    (document.querySelector('#items li:nth-child(1) button') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 20));
    expect(s.selected).toEqual([['a']]);
    expect(document.querySelector('#items li:nth-child(1) button')!.getAttribute('aria-current')).toBe('true');

    // The selected item's text is a field; a change is saved with only that value changed.
    const field = document.querySelector('#items li:nth-child(1) input') as HTMLInputElement;
    expect(field.value).toBe('Milk');
    field.value = 'Oat milk';
    field.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 20));
    expect(s.writes).toEqual([{ path: EXAMPLE, text: '{ "format": "notes/1", "items": [{ "id": "a", "text": "Oat milk" }, { "id": "b", "text": " " }] }', base: 1, label: 'changed the text of a' }]);
    expect(s.rows()[0]).toMatch(/^a\s+Oat milk/);

    s.docs[EXAMPLE] = '{ "format": "notes/1", "items": [ }';
    await s.emit('changed', { path: EXAMPLE });
    expect(s.status()).toBe('/a.notes.json does not load: line 1, expected a value, found `}`');
    expect(s.rows()).toHaveLength(2);

    delete s.docs[EXAMPLE];
    await s.emit('changed', { path: EXAMPLE });
    expect(s.status()).toBe('There is no file /a.notes.json.');
    expect(s.rows()).toEqual([]);
  });
});

describe('skill export and import', () => {
  it('carries a skill to another project as a zip', async () => {
    const from = await project();
    await sh(from, 'skill new notes');
    const saved = await sh(from, 'skill export notes --out /.work/notes.zip');
    expect(saved.out).toMatch(/^Saved \/\.work\/notes\.zip \(7 files, [\d.]+ (?:KB|bytes)\): the skill notes\. Another project takes it with: skill import <file\.zip>\n\/\.work\/ is a dot-folder, so \/\.work\/notes\.zip is left out of the published site\.$/);

    const zip = (await vfs.readFile(from, '/.work/notes.zip')).content as ArrayBuffer;
    const to = await project();
    await vfs.createFile(to, '/notes.zip', zip, { silent: true });
    const imported = await sh(to, 'skill import /notes.zip');
    expect(imported.out.split('\n')[0]).toMatch(/^Imported notes into \/\.skills\/notes\/ \(7 files, /);
    for (const f of Object.keys(skeletonFiles('notes', ''))) {
      expect((await vfs.readFile(to, `/.skills/notes/${f}`)).content).toBe((await vfs.readFile(from, `/.skills/notes/${f}`)).content);
    }
    expect((await sh(to, 'skill import /notes.zip')).err).toBe('skill import: /.skills/notes/ is already in the project');
  });

  it('exports a pinned skill, binary files included', async () => {
    const from = await project();
    await sh(from, 'skill add modeller');
    expect((await sh(from, 'skill export modeller --out /.work/m.zip')).ok).toBe(true);
    const to = await project();
    await vfs.createFile(to, '/m.zip', (await vfs.readFile(from, '/.work/m.zip')).content as ArrayBuffer, { silent: true });
    expect((await sh(to, 'skill import /m.zip')).ok).toBe(true);
    expect((await vfs.readFile(to, '/.skills/modeller/lib/three.js')).content).toBe(libraryFile('modeller/lib/three.js').toString('utf8'));
    expect((await sh(to, 'skill add modeller')).err).toMatch(/already in the project as a local skill/);
  });

  it('needs --out for export, and a zip with a SKILL.md for import', async () => {
    const id = await project({ '/x.zip': 'not a zip' });
    await sh(id, 'skill new notes');
    expect((await sh(id, 'skill export notes')).err).toBe('skill export: needs --out <file.zip>. Example: skill export notes --out /.work/notes.zip');
    expect((await sh(id, 'skill export notes --out /a.tar')).err).toBe('skill export: writes a .zip file: --out /.work/notes.zip');
    expect((await sh(id, 'skill import /x.zip')).err).toMatch(/^skill import: \/x\.zip is not a zip that can be read/);
  });

  /** A project holding a zip of `files` at /in.zip. */
  async function withZip(files: Record<string, string>): Promise<string> {
    const zip = new JSZip();
    for (const [name, text] of Object.entries(files)) zip.file(name, text);
    const id = await project();
    await vfs.createFile(id, '/in.zip', await zip.generateAsync({ type: 'arraybuffer' }), { silent: true });
    return id;
  }
  const SKILL_MD = '---\nname: notes\ndescription: x\n---\n';

  it('refuses a zip that has no SKILL.md, and writes nothing', async () => {
    const id = await withZip({ 'notes/README.md': '# notes', 'notes/engine.js': 'export {}' });
    const r = await sh(id, 'skill import /in.zip');
    expect(r.ok).toBe(false);
    expect(r.err).toBe('skill import: /in.zip has no SKILL.md in notes/; a skill\'s zip holds one folder with SKILL.md in it');
    expect(await stored(id)).toEqual(['/in.zip', '/index.html']);
  });

  // JSZip resolves `..` in a name as it reads the zip, so an absolute path is the one that reaches the check.
  it('refuses a zip with a path that leaves its folder, and writes nothing', async () => {
    const id = await withZip({ 'SKILL.md': SKILL_MD, '/x.js': 'export {}' });
    const r = await sh(id, 'skill import /in.zip');
    expect(r.ok).toBe(false);
    expect(r.err).toBe('skill import: /in.zip has paths that leave its folder');
    expect(await stored(id)).toEqual(['/in.zip', '/index.html']);
  });

  it('refuses a zip of more than 2000 files, and writes nothing', async () => {
    const files: Record<string, string> = { 'notes/SKILL.md': SKILL_MD };
    for (let i = 0; i < 2000; i++) files[`notes/f${i}.txt`] = '';
    const id = await withZip(files);
    const r = await sh(id, 'skill import /in.zip');
    expect(r.ok).toBe(false);
    expect(r.err).toBe('skill import: /in.zip holds 2001 files; a skill has at most 2000');
    expect(await stored(id)).toEqual(['/in.zip', '/index.html']);
  });

  it('refuses to export into /.skills/', async () => {
    const id = await project();
    await sh(id, 'skill new notes');
    const r = await sh(id, 'skill export notes --out /.skills/notes.zip');
    expect(r.ok).toBe(false);
    expect(r.err).toBe('skill export: a zip does not go in /.skills/; save it elsewhere, such as /.work/');
    expect((await stored(id)).filter((f) => f.endsWith('.zip'))).toEqual([]);
  });
});

describe('which skill commands write', () => {
  it('counts every subcommand but list and help as a write, with what each writes', () => {
    expect(commandLineWrites('skill list')).toBe(false);
    expect(commandLineWrites('skill')).toBe(false);
    expect(commandLineWrites('skill add --help')).toBe(false);
    for (const line of ['skill add modeller', 'skill remove modeller', 'skill new notes', 'skill eject modeller', 'skill import /a.zip', 'skill export notes --out /a.zip']) {
      expect(commandLineWrites(line), line).toBe(true);
    }
    expect(writeTargets(['skill', 'add', 'modeller'])).toEqual(['/.skills.json']);
    expect(writeTargets(['skill', 'new', 'notes'])).toEqual(['/.skills/notes/']);
    expect(writeTargets(['skill', 'eject', 'modeller'])).toEqual(['/.skills/modeller/', '/.skills.json']);
    expect(writeTargets(['skill', 'export', 'notes', '--out', '/.work/n.zip'])).toEqual(['/.work/n.zip']);
    expect(writeTargets(['skill', 'import', '/a.zip'])).toBeNull();
    expect(writeTargets(['skill', 'list'])).toEqual([]);
  });
});

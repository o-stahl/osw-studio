import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { memoryVfs, modellerFiles, modellerFile, MODELLER_DIR } from './fixtures';
import { parseAppManifest } from '../manifest';
import { planModules, type ModulePlan } from '../modules';
import { owns, listProjectApps } from '../registry';
import { isTransientPath } from '@/lib/vfs';
import { commandLineWrites, writeTargets } from '@/lib/llm/write-scope';

// The real VFS module stays (for isTransientPath); the shell reaches the project through getActiveVFS.
let project = memoryVfs({});
vi.mock('@/lib/vfs', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/vfs')>();
  return { ...real, getActiveVFS: () => project };
});

// The engine runs here, in-process, in place of the sandboxed frame (which needs a browser).
const calls: string[] = [];
const requests: Array<Record<string, unknown>> = [];
/** What `render` and `export` answer here: three.js needs a browser, so their replies are stand-ins. */
let product: (request: Record<string, unknown>) => unknown = () => ({ error: 'no product set' });
vi.mock('@/lib/skill-apps/engine-host', () => ({
  callEngine: async (_vfs: unknown, _p: string, _app: unknown, call: { fn: string; verb?: string; args: unknown[] }) => {
    calls.push(call.fn === 'verb' ? `verb:${call.verb}` : call.fn);
    if (call.fn === 'verb') requests.push(call.args[0] as Record<string, unknown>);
    if (call.verb === 'render' || call.verb === 'export') return { ok: true, value: product(call.args[0] as Record<string, unknown>), reads: [] };
    const engine = await import(`${MODELLER_DIR}/engine.js`);
    try {
      const value = call.fn === 'verb' ? await engine.verbs[call.verb!](...call.args) : await engine[call.fn](...call.args);
      return { ok: true, value, reads: [] };
    } catch (err) {
      return { ok: false, error: String(err), reads: [] };
    }
  },
}));

function joined(plan: ModulePlan): string[] {
  return plan.modules.map((m) => m.chunks.map((c) => (typeof c === 'string' ? c : c.quoted ? `"URL${c.module}"` : `URL${c.module}`)).join(''));
}

describe('app.json', () => {
  it('reads the modeller manifest', () => {
    const r = parseAppManifest(modellerFile('app.json'), 'modeller');
    expect(r.ok && r.manifest).toMatchObject({ name: 'modeller', command: 'modeller', documents: ['**/*.scene.json'], engine: 'engine.js', imports: {} });
  });

  it.each([
    [{ command: 'cat' }, '"command": `cat` is a built-in command; choose another name'],
    [{ name: 'other' }, '"name" is "modeller", the folder\'s name'],
    [{ colour: 1 }, 'unknown key "colour"; app.json has "name", "version", "command", "documents", "engine", "imports", "screen", "verbs"'],
    [{ verbs: { open: { summary: 'x' } } }, 'verb "open" is answered by OSW Studio; an app cannot define it'],
    [{ documents: ['/.skills/**'] }, '"documents" cannot claim files in /.skills/ or /.server/'],
    [{ engine: '../x.js' }, '"engine" is a path inside the skill folder: "engine.js"'],
    [{ imports: { three: '../lib/three.js' } }, '"imports": "three" names a path inside the skill folder'],
    [{ imports: { three: '/lib/three.js' } }, '"imports": "three" names a path inside the skill folder'],
    [{ screen: '../screen.html' }, '"screen" is a path inside the skill folder: "screen/index.html"'],
    [{ screen: 'screen//index.html' }, '"screen" is a path inside the skill folder: "screen/index.html"'],
    [{ verbs: { render: { summary: 'x', out: 'yes' } } }, 'verb "render": "out" is "optional" or "required"'],
    [{ verbs: { render: { summary: 'x', limit: 0 } } }, 'verb "render": "limit" is seconds, at most 600'],
    [{ verbs: { render: { summary: 'x', limit: 601 } } }, 'verb "render": "limit" is seconds, at most 600'],
    [{ verbs: { render: { summary: 'x', limit: '60' } } }, 'verb "render": "limit" is seconds, at most 600'],
    [{ verbs: { render: { summary: 'x', colour: 1 } } }, 'verb "render": unknown key "colour"; a verb has "summary", "example", "out", "limit"'],
    [{ command: 'skill' }, '"command": `skill` is a built-in command; choose another name'],
    [{ command: 'bash' }, '"command": `bash` is a built-in command; choose another name'],
    [{ command: 'sh' }, '"command": `sh` is a built-in command; choose another name'],
  ])('refuses %j', (change, error) => {
    const base = JSON.parse(modellerFile('app.json'));
    expect(parseAppManifest(JSON.stringify({ ...base, ...change }), 'modeller')).toEqual({ ok: false, error });
  });
});

describe('the engine module plan', () => {
  const folder: Record<string, string> = {
    'engine.js': "import { a } from './lib/a.js';\nimport three from 'three';\nexport const lazy = () => import('./lazy.js');\nexport const v = a + three;",
    'lib/a.js': "export { b as a } from '../b.js';",
    'b.js': 'export const b = 1;',
    'vendor/three.js': 'export default 3;',
    'lazy.js': 'export const l = 1;',
  };
  const read = async (p: string) => folder[p] ?? null;

  it('orders each module after what it imports and names every import by the module it loads', async () => {
    const r = await planModules(read, 'engine.js', { three: 'vendor/three.js' });
    if (!r.ok) throw new Error(r.error);
    expect(r.plan.modules.map((m) => m.path)).toEqual(['b.js', 'lib/a.js', 'vendor/three.js', 'lazy.js', 'engine.js']);
    expect(r.plan.entry).toBe(4);
    expect(joined(r.plan)[1]).toBe("export { b as a } from 'URL0';");
    expect(joined(r.plan)[4]).toBe("import { a } from 'URL1';\nimport three from 'URL2';\nexport const lazy = () => import(\"URL3\");\nexport const v = a + three;");
  });

  it.each([
    ["import x from 'https://cdn.example/x.js';", 'engine.js imports `https://cdn.example/x.js`. A skill\'s code imports only files in its own folder; copy the library into the folder and name it in app.json "imports".'],
    ["import x from 'three';", 'engine.js imports `three`, which app.json "imports" does not name'],
    ["import x from '../outside.js';", 'engine.js imports `../outside.js`, which is outside the skill folder'],
    ["import x from './missing.js';", 'engine.js imports missing.js, which is not in the skill folder'],
  ])('refuses %s', async (source, error) => {
    expect(await planModules(async (p) => (p === 'engine.js' ? source : null), 'engine.js', {})).toEqual({ ok: false, error });
  });

  it('names files that import each other in a circle', async () => {
    const files: Record<string, string> = { 'engine.js': "import './a.js';", 'a.js': "import './b.js';", 'b.js': "import './a.js';" };
    expect(await planModules(async (p) => files[p] ?? null, 'engine.js', {})).toEqual({
      ok: false,
      error: "these files import each other in a circle: a.js → b.js → a.js. A skill's files cannot.",
    });
  });

  it('plans the modeller', async () => {
    const files = modellerFiles();
    const { imports } = JSON.parse(files['/.skills/modeller/app.json']);
    const r = await planModules(async (p) => files[`/.skills/modeller/${p}`] ?? null, 'engine.js', imports);
    // render.js, which brings three.js, is imported only when a picture or a file is asked for.
    expect(r.ok && r.plan.modules.map((m) => m.path)).toEqual(['jsonc.js', 'geometry.js', 'scene.js', 'lib/three.js', 'render.js', 'engine.js']);
  });
});

describe('skill folders in a project', () => {
  it('keeps the top of /.skills/ in memory and folders under it in the project', () => {
    expect(isTransientPath('/.skills/frontend-design.md')).toBe(true);
    expect(isTransientPath('/.server/db/schema.sql')).toBe(true);
    expect(isTransientPath('/.skills/modeller/app.json')).toBe(false);
    expect(isTransientPath('/.skills/modeller/lib/x.js')).toBe(false);
    expect(isTransientPath('/index.html')).toBe(false);
  });

  it('finds the apps, and says why a manifest cannot be used', async () => {
    const vfs = memoryVfs({ ...modellerFiles(), '/.skills/broken/app.json': '{ "name": "broken" }', '/.skills/notes/SKILL.md': '---\nname: notes\n---' });
    const { apps, problems } = await listProjectApps(vfs, 'p');
    expect(apps.map((a) => [a.folder, a.manifest.command])).toEqual([['/.skills/modeller/', 'modeller']]);
    expect(apps[0].description).toMatch(/^3D scenes as data/);
    expect(problems).toEqual(['/.skills/broken/app.json: "version" is a version number: "0.1.0"']);
  });

  it('owns documents anywhere but in skill folders and /.server/', async () => {
    const { apps } = await listProjectApps(memoryVfs(modellerFiles()), 'p');
    expect(owns(apps[0], '/room.scene.json')).toBe(true);
    expect(owns(apps[0], '/.work/room.scene.json')).toBe(true);
    expect(owns(apps[0], '/.skills/modeller/examples/dining.scene.json')).toBe(false);
    expect(owns(apps[0], '/room.json')).toBe(false);
  });
});

describe('an app command in the shell', () => {
  async function run(...cmd: string[]) {
    const { vfsShell } = await import('@/lib/vfs/cli-shell');
    return vfsShell.execute('p', cmd);
  }

  beforeEach(() => {
    calls.length = 0;
    (globalThis as { window?: unknown }).window = globalThis;
    project = memoryVfs({ ...modellerFiles(), '/dining.scene.json': modellerFile('examples/dining.scene.json') });
  });
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  it('answers --help from app.json without running the engine', async () => {
    const r = await run('modeller', '--help');
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('modeller check  [document] [id]   What is wrong: floating, sunk, overlapping, off an edge, parts apart');
    expect(r.stdout).toContain('Instructions: /.skills/modeller/SKILL.md');
    expect(calls).toEqual([]);
  });

  it('checks the only document when none is named, and says what it checked', async () => {
    const r = await run('modeller', 'check');
    expect(r).toMatchObject({ exitCode: 0, stdout: '/dining.scene.json: no problems; checked 5 objects, 5 parts' });
    expect(calls).toEqual(['validate', 'check']);
  });

  it('exits 1 with one problem per line when check finds problems', async () => {
    project.files.set('/dining.scene.json', modellerFile('examples/dining.scene.json').replace('"on": "table", "at": [0.55, 0.25]', '"at": [0.55, 0.77, 0.25]'));
    const r = await run('modeller', 'check', '/dining.scene.json');
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toBe([
      '/dining.scene.json: 1 problem',
      'problem mug: floats 0.01 m above `table`. Replace its "at" with "on": "table", "at": [0.55, 0.25].',
    ].join('\n'));
  });

  it('answers a document that does not load with its errors, each line quoted', async () => {
    project.files.set('/dining.scene.json', modellerFile('examples/dining.scene.json').replace('"material": "glaze" },\n    { "id": "fruit"', '"material": "teak" },\n    { "id": "fruit"'));
    const r = await run('modeller', 'show');
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toBe([
      '/dining.scene.json does not load: 1 error',
      'line 18   { "id": "mug", "shape": "cylinder", "radius": 0.04, "heig…',
      '    no material `teak`; materials: `oak`, `linen`, `glaze`',
    ].join('\n'));
    expect(calls).toEqual(['validate']);
  });

  it('asks which document when there are several, and refuses a file it does not own', async () => {
    project.files.set('/.work/room.scene.json', '{ "format": "scene/1", "objects": [] }');
    const several = await run('modeller', 'check');
    expect(several.exitCode).toBe(2);
    expect(several.stderr).toBe('modeller: the project has 2 documents; name one:\n  /.work/room.scene.json\n  /dining.scene.json');
    const other = await run('modeller', 'check', '/index.html');
    expect(other.stderr).toBe('modeller: /index.html is not a modeller document. modeller works on **/*.scene.json');
  });

  it('runs a verb with a target, and narrows check to one element', async () => {
    const shown = await run('modeller', 'show', 'mug');
    expect(shown.stdout?.split('\n')[0]).toBe('/dining.scene.json');
    expect(shown.stdout?.split('\n')[1]).toBe('mug   cylinder r 0.04 h 0.1   on table at [0.55, 0.25] → [0.55, 0.76, 0.25]   glaze');
    const checked = await run('modeller', 'check', 'mug');
    expect(checked.stdout).toBe('/dining.scene.json (mug): no problems; checked 5 objects, 5 parts');
  });

  it('answers an unknown verb with the verbs there are and an example', async () => {
    const r = await run('modeller', 'paint');
    expect(r).toMatchObject({ exitCode: 2, stderr: 'modeller: no verb `paint`\nVerbs: check, show, render, export. Example: modeller check /dining.scene.json\nMore: modeller --help' });
  });

  it('writes what it printed to a file with >', async () => {
    const r = await run('modeller', 'show', '>', '/outline.txt');
    expect(r.exitCode).toBe(0);
    expect(project.files.get('/outline.txt')).toMatch(/^\/dining\.scene\.json\nrug {3}box/);
  });

  it('says where it cannot run: outside a browser', async () => {
    delete (globalThis as { window?: unknown }).window;
    const r = await run('modeller', 'check');
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toMatch(/^modeller: apps run in an OSW Studio tab/);
    expect(calls).toEqual([]);
  });

  it('leaves a command no app has to "command not found"', async () => {
    const r = await run('sculptor', 'check');
    expect(r.exitCode).toBe(127);
    expect(r.stderr).toMatch(/^sculptor: command not found/);
  });
});

describe("the agent's project context", () => {
  it('lists each app with its command, its documents and where its instructions are', async () => {
    project = memoryVfs(modellerFiles());
    const { buildProjectContext } = await import('@/lib/llm/system-prompt');
    const context = await buildProjectContext(undefined, null, 'p');
    expect(context).toContain('Apps in this project. Each is a shell command; read its SKILL.md before working on its documents:\n- modeller (**/*.scene.json): 3D scenes as data.');
    expect(context).toContain('Read /.skills/modeller/SKILL.md; `modeller --help` lists its commands.');
  });

  it('says nothing about apps in a project without any', async () => {
    project = memoryVfs({ '/index.html': '<h1>hi</h1>' });
    const { buildProjectContext } = await import('@/lib/llm/system-prompt');
    expect(await buildProjectContext(undefined, null, 'p')).not.toContain('Apps in this project');
  });
});

describe('pictures and files from an app', () => {
  const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  let images: Array<{ mediaType: string; data: string; width: number; height: number }> = [];

  async function run(cmd: string[], ctx: Record<string, unknown> = {}) {
    const { vfsShell } = await import('@/lib/vfs/cli-shell');
    return vfsShell.execute('p', cmd, undefined, { onImages: (shots: typeof images) => images.push(...shots), imageInput: true, ...ctx } as never);
  }

  beforeEach(() => {
    calls.length = 0;
    requests.length = 0;
    images = [];
    (globalThis as { window?: unknown }).window = globalThis;
    project = memoryVfs({ ...modellerFiles(), '/dining.scene.json': modellerFile('examples/dining.scene.json') });
    product = (r) => (r.type === 'model/stl' || r.type === 'model/gltf-binary'
      ? { file: { type: r.type, bytes: PNG }, caption: 'the scene, 9 meshes' }
      : { image: PNG, type: r.type ?? 'image/png', width: 4, height: 3, caption: 'the scene from the top' });
  });
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  it('hands a picture to the model as a JPEG, with the check after it', async () => {
    const r = await run(['modeller', 'render', '--view', 'top']);
    expect(r).toMatchObject({ exitCode: 0, stdout: '/dining.scene.json: the scene from the top, 4×3\nno problems; checked 5 objects, 5 parts' });
    expect(requests[0]).toMatchObject({ type: 'image/jpeg', target: null, options: { view: 'top' } });
    expect(images).toEqual([{ mediaType: 'image/jpeg', data: Buffer.from(PNG).toString('base64'), width: 4, height: 3, region: { x: 0, y: 0, w: 4, h: 3 } }]);
  });

  it('saves a picture with --out, asking for the type its name gives, and says a dot-folder is not published', async () => {
    const r = await run(['modeller', 'render', '--out', '/.work/views/top.png']);
    expect(requests[0]).toMatchObject({ type: 'image/png', options: {} });
    expect(r.stdout).toBe([
      '/dining.scene.json: saved /.work/views/top.png (11 bytes): the scene from the top, 4×3',
      '/.work/ is a dot-folder, so /.work/views/top.png is left out of the published site.',
      'no problems; checked 5 objects, 5 parts',
    ].join('\n'));
    expect([...new Uint8Array(project.files.get('/.work/views/top.png') as unknown as ArrayBuffer)]).toEqual([...PNG]);
    expect(images).toEqual([]);
  });

  it('writes an export only to a file named for what it holds', async () => {
    expect((await run(['modeller', 'export', '--out', '/m.glb'])).stdout).toMatch(/^\/dining\.scene\.json: saved \/m\.glb \(11 bytes\): the scene, 9 meshes$/m);
    product = () => ({ file: { type: 'model/stl', bytes: PNG }, caption: 'x' });
    const wrong = await run(['modeller', 'export', '--out', '/n.glb']);
    expect(wrong).toMatchObject({ exitCode: 2, stderr: 'modeller export: made model/stl, which does not go in a .glb file' });
    expect(project.files.has('/n.glb')).toBe(false);
  });

  it('asks for --out where a verb must save, and refuses it where a verb only prints', async () => {
    expect((await run(['modeller', 'export'])).stderr).toBe('modeller export: needs --out <file>. Example: modeller export /dining.scene.json table --out /models/table.stl');
    expect((await run(['modeller', 'show', '--out', '/x.txt'])).stderr).toBe('modeller show: prints its result and saves no file. To keep what it prints, end the command with > /x.txt');
    expect(calls.filter((c) => c.startsWith('verb:'))).toEqual([]);
  });

  it('gives the outline in a picture\'s place to a model that reads none, and says where pictures cannot go', async () => {
    const outline = await run(['modeller', 'render'], { imageInput: false });
    expect(outline.stdout?.split('\n').slice(0, 2)).toEqual([
      '/dining.scene.json: the model doing this task does not read pictures; the outline (modeller show) in its place:',
      'rug   box 2.4 × 0.01 × 1.7   at [0, 0, 0]   linen',
    ]);
    expect(calls).toContain('verb:show');
    expect(calls).not.toContain('verb:render');
    const nowhere = await run(['modeller', 'render'], { onImages: undefined });
    expect(nowhere).toMatchObject({ exitCode: 2, stderr: 'modeller render: this shell cannot pass pictures on. Save one with --out <file.png>.' });
  });

  it('counts a verb with --out as a write, for Chat mode and write scopes', () => {
    expect(commandLineWrites('modeller export --out /models/room.glb')).toBe(true);
    expect(commandLineWrites('modeller render --out=/a.png')).toBe(true);
    expect(commandLineWrites('modeller render --view top')).toBe(false);
    expect(writeTargets(['modeller', 'export', 'table', '--out', '/models/t.stl'])).toEqual(['/models/t.stl']);
    expect(writeTargets(['modeller', 'render', '--out=/a.png'])).toEqual(['/a.png']);
    expect(writeTargets(['modeller', 'export', '--out'])).toBeNull();
  });
});

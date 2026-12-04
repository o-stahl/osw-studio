// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { modellerFiles, DINING_SCENE, MODELLER_DIR } from './fixtures';

vi.mock('@/lib/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/utils')>()),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// Engines run here, in-process, in place of the sandboxed frame. The modeller is the real engine;
// `palette` is a stand-in whose check reads another file of the project, /colors.txt.
const calls: string[] = [];
/** While set, a modeller check waits for it: a check slower than a write's reply waits. */
let hold: Promise<void> | null = null;
vi.mock('@/lib/skill-apps/engine-host', () => ({
  callEngine: async (
    fs: import('@/lib/vfs').VirtualFileSystem,
    projectId: string,
    app: { folder: string },
    call: { fn: string; verb?: string; args: Array<{ path: string; text: string }> },
  ) => {
    calls.push(`${app.folder.split('/')[2]}:${call.fn}`);
    if (app.folder === '/.skills/palette/') {
      const doc = call.args[0];
      if (call.fn === 'validate') return { ok: true, value: /^\[/.test(doc.text) ? [] : [{ line: 1, text: 'a palette is a list of colour names' }], reads: [] };
      const known = String((await fs.readFile(projectId, '/colors.txt')).content).split('\n');
      const names: string[] = JSON.parse(doc.text);
      const findings = names.filter((n) => !known.includes(n)).map((n) => ({ id: n, level: 'problem', code: 'unknown', text: `no colour \`${n}\` in /colors.txt` }));
      return { ok: true, value: { findings, summary: `${names.length} colours` }, reads: ['/colors.txt'] };
    }
    if (call.fn === 'check' && hold) await hold;
    const engine = await import(`${MODELLER_DIR}/engine.js`);
    const value = call.fn === 'verb' ? await engine.verbs[call.verb!](...call.args) : await engine[call.fn](...call.args);
    return { ok: true, value, reads: [] };
  },
}));

/** Set when a command joins a check already running (`runningCheck` found it). */
let joined = false;
vi.mock('@/lib/skill-apps/checks', async (actual) => {
  const real = await actual<typeof import('@/lib/skill-apps/checks')>();
  return {
    ...real,
    runningCheck: (...args: Parameters<typeof real.runningCheck>) => {
      const found = real.runningCheck(...args);
      if (found) joined = true;
      return found;
    },
  };
});

import { vfs } from '@/lib/vfs';
import { checkText, forgetStates } from '../checks';
import { engineRunner } from '../engines';
import { listProjectApps } from '../registry';
import { appDocumentsAtEnd, newAppRun, type AppRun } from '../write-guard';

globalThis.indexedDB = new IDBFactory();

const EXAMPLE = DINING_SCENE;
const MUG = '"on": "table", "at": [0.55, 0.25], "material": "glaze"';
const FLOATING = EXAMPLE.replace(MUG, '"at": [0.55, 0.77, 0.25], "material": "glaze"');
const TEAK = EXAMPLE.replace(MUG, '"on": "table", "at": [0.55, 0.25], "material": "teak"');
/** The example with one more object, so writing it is a change. */
const WITH_BOWL = EXAMPLE.replace('    { "id": "fruit"', '    { "id": "bowl", "shape": "cylinder", "radius": 0.1, "height": 0.06, "on": "table", "at": [-0.4, -0.2], "material": "glaze" },\n    { "id": "fruit"');
const NO_OUTPUT = 'Command succeeded with no output';

let seq = 0;
let id = '';
let run: AppRun;

async function project(files: Record<string, string> = {}): Promise<string> {
  await vfs.init();
  const p = await vfs.createProject('guard', 'fixture', `p-guard-${++seq}`);
  for (const [path, content] of Object.entries({ ...modellerFiles(), ...files })) await vfs.createFile(p.id, path, content);
  return p.id;
}

async function bash(command: string): Promise<string> {
  const { toolRegistry } = await import('@/lib/llm/tool-registry');
  const call = { id: 't', type: 'function' as const, function: { name: 'bash', arguments: JSON.stringify({ command }) } };
  return String(await toolRegistry.execute(call, id, { agentType: 'orchestrator', appRun: run } as never));
}

const write = (path: string, text: string) => bash(`cat > ${path} << 'EOF'\n${text}\nEOF`);
const read = async (path: string) => String((await vfs.readFile(id, path)).content);

beforeEach(async () => {
  calls.length = 0;
  forgetStates();
  run = newAppRun();
  id = await project({ '/dining.scene.json': EXAMPLE });
});

describe('a write that would stop a document loading', () => {
  it('is refused: the reply starts with it, quotes the line, and the file is as it was', async () => {
    const out = await write('/dining.scene.json', TEAK);
    expect(out.split('\n').slice(0, 3)).toEqual([
      'Error: Not written: /dining.scene.json would no longer load. The file is as it was.',
      'line 18   { "id": "mug", "shape": "cylinder", "radius": 0.04, "heig…',
      '    no material `teak`; materials: `oak`, `linen`, `glaze`',
    ]);
    expect(await read('/dining.scene.json')).toBe(EXAMPLE);
    expect(run.written.size).toBe(0);
  });

  it('passes when the same call puts it right again', async () => {
    const out = await bash(`cat > /dining.scene.json << 'EOF'\n${TEAK}\nEOF\ncat > /dining.scene.json << 'EOF'\n${WITH_BOWL}\nEOF`);
    expect(out).toBe(`${NO_OUTPUT}\n\n/dining.scene.json: no problems; checked 6 objects, 5 parts`);
  });
});

describe('a document that did not load before, or is new', () => {
  it('stays written, with its errors, and the count before', async () => {
    // Broken by the person in the editor, which the guard does not watch.
    await vfs.updateFile(id, '/dining.scene.json', TEAK.replace('"material": "oak"', '"material": "elm"'));
    const out = await write('/dining.scene.json', TEAK);
    expect(out).toMatch(/^\/dining\.scene\.json: written; does not load yet \(1 error, 2 before\)/m);
    expect(out.startsWith('Error:')).toBe(false);
  });

  it('is never refused when it is new', async () => {
    const out = await write('/room.scene.json', '{ "format": "scene/1", "objects": [ { "id": "a", "shape": "cone" } ] }');
    expect(out).toContain('/room.scene.json: written; does not load yet (1 error)');
    expect(await vfs.fileExists(id, '/room.scene.json')).toBe(true);
  });
});

describe('a document that loads after the write', () => {
  it('is checked, and the result is a change from the last check', async () => {
    expect(await write('/dining.scene.json', WITH_BOWL)).toContain('/dining.scene.json: no problems; checked 6 objects, 5 parts');
    const floating = await write('/dining.scene.json', FLOATING);
    expect(floating).toContain([
      '/dining.scene.json: 1 new problem',
      'new     mug: floats 0.01 m above `table`. Replace its "at" with "on": "table", "at": [0.55, 0.25].',
    ].join('\n'));
    expect(await write('/dining.scene.json', FLOATING.replace('"id": "fruit"', '"id": "pear"'))).toContain('/dining.scene.json: no change, 1 remains\nremains mug: floats');
    expect(await write('/dining.scene.json', EXAMPLE)).toContain('/dining.scene.json: 1 fixed, no problems left');
  });

  // Seen with a real model: `ss … && modeller check` in one command line. The check inside the line
  // replaced the record of the last check, and the write that made the problem read as "no change".
  it('is compared with the check from before the command, though a check ran inside the same command line', async () => {
    expect(await bash('modeller check')).toContain('no problems');
    const out = await bash(`cat > /dining.scene.json << 'EOF'\n${FLOATING}\nEOF\nmodeller check`);
    expect(out).toContain('/dining.scene.json: 1 new problem\nnew     mug: floats 0.01 m above `table`.');
    expect(out).not.toContain('no change');
  });

  it('lists the problems plainly when the last check was of other text than the file had', async () => {
    expect(await bash('modeller check')).toContain('no problems');
    await vfs.updateFile(id, '/dining.scene.json', WITH_BOWL);
    const out = await write('/dining.scene.json', FLOATING);
    expect(out).toContain('/dining.scene.json: 1 problem\nproblem mug: floats 0.01 m above `table`.');
  });

  it('lists the problems as they are when there is no earlier check to compare with', async () => {
    const out = await write('/dining.scene.json', FLOATING);
    expect(out).toContain('/dining.scene.json: 1 problem\nproblem mug: floats 0.01 m above `table`.');
  });

  it('compares with a check `modeller check` ran', async () => {
    await vfs.updateFile(id, '/dining.scene.json', FLOATING);
    expect(await bash('modeller check')).toContain('1 problem');
    expect(await write('/dining.scene.json', EXAMPLE)).toContain('1 fixed, no problems left');
  });

  it('is joined by `modeller check` while it is still running, not run twice', async () => {
    let release!: () => void;
    hold = new Promise((resolve) => { release = resolve; });
    const { apps } = await listProjectApps(vfs, id);
    const started = checkText(engineRunner(vfs, id)!, id, apps[0], '/dining.scene.json', EXAMPLE);
    joined = false;
    const command = bash('modeller check');
    // Released once the command has found the running check, however long a loaded machine takes.
    for (let i = 0; i < 500 && !joined && calls.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    hold = null;
    await started;
    expect(await command).toBe('/dining.scene.json: no problems; checked 5 objects, 5 parts');
    expect(calls).toEqual(['modeller:check']);
  });

  it('does nothing for a command that writes no document, and nothing at all for a read', async () => {
    expect(await bash('echo hi > /notes.txt')).toBe(NO_OUTPUT);
    await bash('cat /dining.scene.json');
    expect(calls).toEqual([]);
  });

  it('does nothing in a project without apps', async () => {
    id = (await vfs.createProject('plain', 'fixture', `p-guard-plain-${++seq}`)).id;
    await vfs.createFile(id, '/x.scene.json', 'not a scene');
    expect(await bash('echo more >> /x.scene.json')).toBe(NO_OUTPUT);
  });
});

describe('a file a check read', () => {
  it('being written runs that check again', async () => {
    const palette = { name: 'palette', version: '0.1.0', command: 'palette', documents: ['**/*.palette.json'], engine: 'engine.js' };
    await vfs.createFile(id, '/.skills/palette/app.json', JSON.stringify(palette));
    await vfs.createFile(id, '/.skills/palette/SKILL.md', '---\nname: palette\ndescription: colour lists\n---');
    await vfs.createFile(id, '/.skills/palette/engine.js', 'export function validate() { return []; }');
    await vfs.createFile(id, '/colors.txt', 'red\ngreen');
    expect(await write('/brand.palette.json', '["red", "teal"]')).toContain('/brand.palette.json: 1 problem\nproblem teal: no colour `teal` in /colors.txt.');
    const out = await bash("printf 'red\\ngreen\\nteal' > /colors.txt");
    expect(out).toBe(`${NO_OUTPUT}\n\n/brand.palette.json (it reads /colors.txt): 1 fixed, no problems left`);
  });
});

describe('at the end of a task', () => {
  it('names the documents it wrote that are not right, once', async () => {
    await write('/dining.scene.json', FLOATING);
    await write('/room.scene.json', '{ "format": "scene/1", "objects": [ { "id": "a", "shape": "cone" } ] }');
    expect(await appDocumentsAtEnd(vfs, id, run)).toBe([
      'Before finishing: 2 documents written in this task are not right yet.',
      '- /dining.scene.json: 1 problem: modeller check /dining.scene.json',
      '- /room.scene.json does not load (1 error): modeller check /room.scene.json',
      'Fix them, or report complete again with why they stay as they are in --remaining.',
    ].join('\n'));
    expect(await appDocumentsAtEnd(vfs, id, run)).toBeNull();
  });

  it('says nothing about documents the task did not write', async () => {
    await vfs.updateFile(id, '/dining.scene.json', FLOATING);
    await bash('echo hi > /notes.txt');
    expect(await appDocumentsAtEnd(vfs, id, run)).toBeNull();
  });
});

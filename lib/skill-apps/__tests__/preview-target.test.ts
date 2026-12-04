// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { memoryVfs, modellerFiles, modellerFile } from './fixtures';

/**
 * What `preview <path>` puts in the preview pane, and what it answers. A page goes to the site as
 * before. An app's document goes to the app's screen and a picture is shown as a picture. Anything
 * else has nothing to show, and the command says so instead of reporting a navigation.
 */

let project = memoryVfs({});
vi.mock('@/lib/vfs', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/vfs')>();
  return { ...real, getActiveVFS: () => project };
});
vi.mock('@/lib/skill-apps/engine-host', () => ({ callEngine: async () => ({ ok: false, error: 'no engine here', reads: [] }) }));

import { previewReply, previewTarget, showInPreview, imageTypeOf } from '../preview-target';
import { setAppSelection, clearAppSelection } from '../selection';

const SCENE = modellerFile('examples/dining.scene.json');
const base = () => ({ ...modellerFiles(), '/index.html': '<h1>Home</h1>', '/dining.scene.json': SCENE, '/renders/top.png': 'png', '/logo.svg': '<svg/>', '/data.json': '{}', '/notes.md': '# n' });
const target = (path: string) => previewTarget(project, 'p', path);

beforeEach(() => {
  project = memoryVfs(base());
  clearAppSelection('p');
});

describe('what a path shows', () => {
  it.each([
    ['/', '/'], ['/about', '/about'], ['about', '/about'], ['/about.html', '/about.html'], ['/blog/', '/blog/'], ['/user/john.doe', '/user/john.doe'], ['./pricing', '/pricing'],
  ])('%s is a page of the site', async (given, path) => {
    expect(await target(given)).toEqual({ kind: 'page', path });
  });

  it('an app\'s document goes to its screen', async () => {
    expect(await target('/dining.scene.json')).toEqual({ kind: 'document', path: '/dining.scene.json', folder: '/.skills/modeller/', command: 'modeller', screen: true });
    expect(await target('dining.scene.json')).toMatchObject({ kind: 'document', path: '/dining.scene.json' });
  });

  it('a picture is a picture', async () => {
    expect(await target('/renders/top.png')).toEqual({ kind: 'image', path: '/renders/top.png' });
    expect(await target('/logo.svg')).toEqual({ kind: 'image', path: '/logo.svg' });
    expect(imageTypeOf('/a/B.JPG')).toBe('image/jpeg');
    expect(imageTypeOf('/a.glb')).toBeNull();
  });

  it('a document or a picture that is not there is missing, not a page', async () => {
    expect(await target('/nope.scene.json')).toEqual({ kind: 'missing', path: '/nope.scene.json' });
    expect(await target('/renders/nope.png')).toEqual({ kind: 'missing', path: '/renders/nope.png' });
  });

  it('any other file that exists has nothing to show', async () => {
    expect(await target('/data.json')).toEqual({ kind: 'other', path: '/data.json' });
    expect(await target('/notes.md')).toEqual({ kind: 'other', path: '/notes.md' });
  });

  it('a skill\'s own example is not a document of the project', async () => {
    expect(await target('/.skills/modeller/examples/dining.scene.json')).toEqual({ kind: 'other', path: '/.skills/modeller/examples/dining.scene.json' });
  });
});

describe('the command\'s reply', () => {
  it('names what the pane shows and how to get the site back', async () => {
    expect(previewReply(await target('/about'))).toEqual({ ok: true, text: 'Preview navigated to /about', request: { kind: 'page', path: '/about' } });
    expect(previewReply(await target('/dining.scene.json'))).toEqual({
      ok: true,
      text: 'Preview shows /dining.scene.json in the modeller screen, and follows each change to the file. `preview /` brings the site back.',
      request: { kind: 'document', path: '/dining.scene.json', folder: '/.skills/modeller/' },
    });
    expect(previewReply(await target('/renders/top.png'))).toEqual({ ok: true, text: 'Preview shows /renders/top.png. `preview /` brings the site back.', request: { kind: 'image', path: '/renders/top.png' } });
  });

  it('is an error, with nothing asked of the pane, for what cannot be shown', async () => {
    expect(previewReply(await target('/nope.scene.json'))).toEqual({ ok: false, text: 'Error: preview: no file /nope.scene.json' });
    expect(previewReply(await target('/data.json'))).toEqual({ ok: false, text: "Error: preview: /data.json is not a page, a picture or an app's document, so there is nothing to show. `cat /data.json` reads it." });
  });

  it('says so when the document\'s app has no screen', async () => {
    const manifest = JSON.parse(modellerFile('app.json'));
    delete manifest.screen;
    project = memoryVfs({ ...base(), '/.skills/modeller/app.json': JSON.stringify(manifest) });
    expect(previewReply(await target('/dining.scene.json'))).toEqual({ ok: false, text: 'Error: preview: /dining.scene.json is a modeller document, and modeller has no screen. `modeller --help` lists what it can show.' });
  });
});

describe('showing it in this tab', () => {
  it('brings the pane on screen, then tells it what to show', () => {
    const seen: Array<[string, unknown]> = [];
    const note = (e: Event) => seen.push([e.type, (e as CustomEvent).detail ?? null]);
    window.addEventListener('showPreview', note);
    window.addEventListener('previewNavigate', note);
    showInPreview('p', { kind: 'page', path: '/about' });
    showInPreview('p', { kind: 'document', path: '/dining.scene.json', folder: '/.skills/modeller/' });
    showInPreview('p', { kind: 'image', path: '/renders/top.png' });
    window.removeEventListener('showPreview', note);
    window.removeEventListener('previewNavigate', note);
    expect(seen).toEqual([
      ['showPreview', { projectId: 'p' }], ['previewNavigate', { projectId: 'p', path: '/about', shown: null }],
      ['showPreview', { projectId: 'p' }], ['previewNavigate', { projectId: 'p', path: '/dining.scene.json', shown: { kind: 'document', path: '/dining.scene.json', folder: '/.skills/modeller/' } }],
      ['showPreview', { projectId: 'p' }], ['previewNavigate', { projectId: 'p', path: '/renders/top.png', shown: { kind: 'image', path: '/renders/top.png' } }],
    ]);
  });
});

describe('the page commands given an app\'s document', () => {
  async function run(...cmd: string[]) {
    const { vfsShell } = await import('@/lib/vfs/cli-shell');
    return vfsShell.execute('p', cmd);
  }

  it('`screenshot` names the app\'s command that makes a picture, whatever else was asked', async () => {
    const said = 'screenshot: /dining.scene.json is a modeller document, not a page. `modeller render /dining.scene.json` makes a picture of it.';
    expect((await run('screenshot', '/dining.scene.json')).stderr).toBe(said);
    expect((await run('screenshot', 'dining.scene.json', '--width', '375', '--out', '/shots/a.png')).stderr).toBe(said);
  });

  it('`inspect` names the app\'s command that prints it', async () => {
    const r = await run('inspect', '/dining.scene.json');
    expect([r.exitCode, r.stderr]).toEqual([1, 'inspect: /dining.scene.json is a modeller document, not a page. `modeller show /dining.scene.json` prints it in outline.']);
  });

  it('points at the app\'s help when the app has no such command', async () => {
    const manifest = JSON.parse(modellerFile('app.json'));
    delete manifest.verbs.render;
    delete manifest.verbs.show;
    project = memoryVfs({ ...base(), '/.skills/modeller/app.json': JSON.stringify(manifest) });
    expect((await run('screenshot', '/dining.scene.json')).stderr).toBe('screenshot: /dining.scene.json is a modeller document, not a page. `modeller --help` lists what modeller does with it.');
    expect((await run('inspect', '/dining.scene.json')).stderr).toBe('inspect: /dining.scene.json is a modeller document, not a page. `modeller --help` lists what modeller does with it.');
  });

  it('is asked nothing about apps for a page, or for a file no app owns', async () => {
    const { documentInstead } = await import('@/lib/vfs/shell/commands/render-shared');
    const env = { vfs: { listFilePaths: async () => { throw new Error('a page needs no look at the apps'); } }, projectId: 'p', args: [] } as never;
    expect(await documentInstead(env, 'inspect', '/index.html')).toBeNull();
    expect(await documentInstead(env, 'screenshot', '/about')).toBeNull();
    expect(await documentInstead({ vfs: project, projectId: 'p', args: [] } as never, 'inspect', '/data.json')).toBeNull();
  });
});

describe('the host\'s own verbs of an app with a screen', () => {
  async function run(...cmd: string[]) {
    const { vfsShell } = await import('@/lib/vfs/cli-shell');
    return vfsShell.execute('p', cmd);
  }

  it('`selection` says nothing is selected, and where selecting is done', async () => {
    const r = await run('modeller', 'selection');
    expect([r.exitCode, r.stdout]).toEqual([0, 'nothing is selected. The user selects in the modeller screen; `preview <document>` opens it.']);
  });

  it('`selection` names the document and the ids, and how to read one in detail', async () => {
    setAppSelection('p', '/dining.scene.json', ['mug', 'table.top']);
    const r = await run('modeller', 'selection');
    expect([r.exitCode, r.stdout]).toEqual([0, '/dining.scene.json: the user has selected `mug`, `table.top`\nIn detail: modeller show /dining.scene.json mug']);
  });

  it('`selection` does not report what was selected in a file that is not the app\'s', async () => {
    setAppSelection('p', '/data.json', ['x']);
    expect((await run('modeller', 'selection')).stdout).toMatch(/^nothing is selected/);
  });

  it('`open` is not a verb: the reply gives the preview command for the document', async () => {
    const named = await run('modeller', 'open', '/dining.scene.json');
    expect([named.exitCode, named.stderr]).toEqual([2, 'modeller: no verb `open`. The preview pane shows a document in the modeller screen: preview /dining.scene.json']);
    expect((await run('modeller', 'open')).stderr).toBe('modeller: no verb `open`. The preview pane shows a document in the modeller screen: preview /dining.scene.json');
  });

  it('help lists the screen\'s two commands', async () => {
    const help = (await run('modeller', '--help')).stdout ?? '';
    expect(help.split('\n').slice(help.split('\n').indexOf("On the user's screen:"), help.split('\n').indexOf("On the user's screen:") + 3)).toEqual([
      "On the user's screen:",
      '  preview <document>   Shows the document in the modeller screen; it follows every change',
      '  modeller selection   What the user has selected there',
    ]);
  });

  describe('with no tab of its own (a server run, MCP)', () => {
    const ask = async (runEngineInBrowser?: (job: unknown) => Promise<unknown>) => {
      vi.stubGlobal('window', undefined);
      try {
        const { vfsShell } = await import('@/lib/vfs/cli-shell');
        return await vfsShell.execute('p', ['modeller', 'selection'], undefined, (runEngineInBrowser ? { runEngineInBrowser } : {}) as never);
      } finally {
        vi.unstubAllGlobals();
      }
    };

    it('`selection` is asked of an open tab, which is where the screen is', async () => {
      const jobs: unknown[] = [];
      const r = await ask(async (job) => { jobs.push(job); return { ok: true, value: { path: '/dining.scene.json', ids: ['mug'] }, reads: [] }; });
      expect(jobs).toEqual([{ projectId: 'p', folder: '/.skills/modeller/', fn: 'selection', args: [], limitMs: 5000 }]);
      expect(r.stdout).toBe('/dining.scene.json: the user has selected `mug`\nIn detail: modeller show /dining.scene.json mug');
    });

    it('`selection` reads the tab\'s answer field by field', async () => {
      expect((await ask(async () => ({ ok: true, value: null, reads: [] }))).stdout).toMatch(/^nothing is selected/);
      expect((await ask(async () => ({ ok: true, value: { path: 7, ids: 'mug' }, reads: [] }))).stdout).toMatch(/^nothing is selected/);
      expect((await ask(async () => ({ ok: true, value: { path: '/dining.scene.json', ids: [1, 'plate', null] }, reads: [] }))).stdout).toMatch(/has selected `plate`\n/);
    });

    it('`selection` says why when no tab answers, or none can be asked', async () => {
      expect((await ask(async () => ({ ok: false, error: 'no OSW Studio tab is open for this account', reads: [], unavailable: true }))).stderr).toBe('modeller selection: the modeller screen is in an OSW Studio tab, and none has this project open. Open the project in OSW Studio.');
      expect((await ask(async () => ({ ok: false, error: 'the tab went away', reads: [] }))).stderr).toBe('modeller selection: the tab went away');
      expect((await ask()).stderr).toBe('modeller selection: the modeller screen is in an OSW Studio tab, and this shell cannot reach one. Open the project in OSW Studio.');
    });
  });

  it('an app without a screen has neither', async () => {
    const manifest = JSON.parse(modellerFile('app.json'));
    delete manifest.screen;
    project = memoryVfs({ ...base(), '/.skills/modeller/app.json': JSON.stringify(manifest) });
    expect((await run('modeller', 'selection')).stderr).toBe('modeller selection: modeller has no screen, so there is nothing to select in');
    expect((await run('modeller', 'open')).stderr).toMatch(/^modeller: no verb `open`, and modeller has no screen to open a document in\nVerbs: check, show, render, export\./);
    expect((await run('modeller', '--help')).stdout).not.toMatch(/On the user's screen|selection/);
  });
});

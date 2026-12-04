// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'fs';
import path from 'path';
import { MODELLER_DIR, modellerFile } from './fixtures';
import { parseAppManifest, type AppManifest } from '../manifest';
import { buildScreen } from '../screen';
import type { FolderFile } from '../context';

/**
 * An app's screen is prepared from the skill folder alone: the page's stylesheets go into the page,
 * its one module script and what that imports are planned for the frame to load from blob URLs, and
 * whatever the frame could not have loaded is refused by name before anything is shown.
 */

function folder(files: Record<string, string>): Map<string, FolderFile> {
  return new Map(Object.entries(files).map(([p, content]) => [p, { content, updatedAt: new Date(1), size: content.length }]));
}

function modellerFolder(): Map<string, FolderFile> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full, `${rel}${name}/`);
      else out[`${rel}${name}`] = readFileSync(full, 'utf8');
    }
  };
  walk(MODELLER_DIR, '');
  return folder(out);
}

const manifest = (extra: Partial<AppManifest> = {}): AppManifest => ({
  name: 'notes', version: '0.1.0', command: 'notes', documents: ['**/*.note.json'], engine: 'engine.js', imports: {}, screen: 'screen/index.html', verbs: {}, ...extra,
});
const page = (body: string, head = '') => `<!doctype html><html lang="en"><head>${head}</head><body>${body}</body></html>`;
const SCRIPT = '<script type="module" src="./screen.js"></script>';

describe('the modeller\'s screen', () => {
  it('is built from its folder: styles in the page, the script and its imports planned', async () => {
    const parsed = parseAppManifest(modellerFile('app.json'), 'modeller');
    expect(parsed.ok && parsed.manifest.screen).toBe('screen/index.html');
    const built = await buildScreen(modellerFolder(), (parsed as { manifest: AppManifest }).manifest);
    expect(built.ok, built.ok ? '' : built.error).toBe(true);
    if (!built.ok) return;
    const { page: made, plan, entry } = built.screen;
    expect(made.head).toContain('<style>');
    expect(made.head).toContain(modellerFile('screen/screen.css').split('\n')[1]);
    expect(made.head + made.body).not.toMatch(/<script|<link/i);
    expect(made.body).toContain('<canvas id="canvas"');
    expect(made.htmlAttributes).toBe(' lang="en"');
    const paths = plan.modules.map((m) => m.path);
    expect(paths[entry]).toBe('screen/screen.js');
    expect(entry).toBe(paths.length - 1);
    expect([...paths].sort()).toEqual(['edit.js', 'engine.js', 'geometry.js', 'jsonc.js', 'lib/three.js', 'render.js', 'scene.js', 'screen/orbit.js', 'screen/screen.js']);
    // Each module comes after the modules it imports.
    for (const [i, m] of plan.modules.entries()) for (const c of m.chunks) if (typeof c !== 'string') expect(c.module).toBeLessThan(i);
  });
});

describe('what a screen page may load', () => {
  const files = (html: string, more: Record<string, string> = {}) => folder({ 'screen/index.html': html, 'screen/screen.js': 'export {};', ...more });

  it('takes a stylesheet and a module from other folders of the skill', async () => {
    const built = await buildScreen(
      folder({ 'screen/index.html': page('<script type="module" src="../ui/main.js"></script>', '<link rel="stylesheet" href="../ui/look.css">'), 'ui/main.js': "import './part.js';", 'ui/part.js': 'export {};', 'ui/look.css': 'body { margin: 0 }' }),
      manifest(),
    );
    expect(built.ok && built.screen.plan.modules.map((m) => m.path)).toEqual(['ui/part.js', 'ui/main.js']);
    expect(built.ok && built.screen.page.head).toBe('<style>body { margin: 0 }</style>');
  });

  it.each([
    ['an inline script', page('<script>alert(1)</script>' + SCRIPT), 'screen/index.html: a screen\'s script is a module file of the skill folder: <script type="module" src="./screen.js"></script>. Inline and classic scripts do not run in the screen\'s frame.'],
    ['a classic script', page('<script src="./screen.js"></script>'), 'screen/index.html: a screen\'s script is a module file of the skill folder: <script type="module" src="./screen.js"></script>. Inline and classic scripts do not run in the screen\'s frame.'],
    ['a script from another site', page('<script type="module" src="https://cdn.example/three.js"></script>'), 'screen/index.html: the script `https://cdn.example/three.js` is not a file of the skill folder. Copy it into the folder and name it by a relative path.'],
    ['a script from the project root', page('<script type="module" src="/app.js"></script>'), 'screen/index.html: the script `/app.js` is not a file of the skill folder. Copy it into the folder and name it by a relative path.'],
    ['a script outside the folder', page('<script type="module" src="../../x.js"></script>'), 'screen/index.html: the script `../../x.js` is outside the skill folder'],
    ['two scripts', page(SCRIPT + '<script type="module" src="./more.js"></script>'), 'screen/index.html: a screen has one module script; import the rest from screen/screen.js'],
    ['no script', page('<p>Hello</p>'), 'screen/index.html: no script. A screen needs one: <script type="module" src="./screen.js"></script>'],
    ['a stylesheet from another site', page(SCRIPT, '<link rel="stylesheet" href="https://fonts.example/a.css">'), 'screen/index.html: the stylesheet `https://fonts.example/a.css` is not a file of the skill folder. Copy it into the folder and name it by a relative path.'],
    ['a stylesheet that is not there', page(SCRIPT, '<link rel="stylesheet" href="./missing.css">'), 'screen/index.html: the stylesheet `./missing.css` is not in the skill folder'],
  ])('refuses %s', async (_what, html, error) => {
    expect(await buildScreen(files(html), manifest())).toEqual({ ok: false, error });
  });

  it('refuses a script that imports from outside the folder, by the module that does', async () => {
    const built = await buildScreen(files(page(SCRIPT), { 'screen/screen.js': "import 'https://cdn.example/x.js';" }), manifest());
    expect(built).toEqual({ ok: false, error: 'screen/screen.js imports `https://cdn.example/x.js`. A skill\'s code imports only files in its own folder; copy the library into the folder and name it in app.json "imports".' });
  });

  it('says when the script the page names is not in the folder', async () => {
    expect(await buildScreen(folder({ 'screen/index.html': page(SCRIPT) }), manifest())).toEqual({ ok: false, error: "the screen's script screen/screen.js is not in the skill folder" });
  });

  it('says when the app has no screen, or its page is not in the folder', async () => {
    expect(await buildScreen(files(page(SCRIPT)), manifest({ screen: undefined }))).toEqual({ ok: false, error: 'notes has no screen: its app.json names none' });
    expect(await buildScreen(folder({}), manifest())).toEqual({ ok: false, error: 'screen/index.html, the screen app.json names, is not in the skill folder' });
  });

  it('drops what would repoint or redirect the page, and other links', async () => {
    const built = await buildScreen(files(page(SCRIPT, '<base href="https://elsewhere.example/"><meta http-equiv="refresh" content="0;url=https://elsewhere.example/"><link rel="icon" href="https://elsewhere.example/i.png"><meta name="viewport" content="width=device-width"><title>Notes</title>')), manifest());
    expect(built.ok && built.screen.page.head).toBe('<meta name="viewport" content="width=device-width"><title>Notes</title>');
  });

  it('writes the root elements\' attributes out again, escaped and without event handlers', async () => {
    const html = '<!doctype html><html lang="en" data-x="a<head>b&quot;c"><head></head><body class="dark" onload="steal()">' + SCRIPT + '</body></html>';
    const built = await buildScreen(files(html), manifest());
    expect(built.ok && built.screen.page).toMatchObject({ htmlAttributes: ' lang="en" data-x="a&lt;head&gt;b&quot;c"', bodyAttributes: ' class="dark"' });
  });
});

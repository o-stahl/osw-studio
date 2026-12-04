/**
 * An app's screen: the page a person sees a document in, built from the skill's folder alone.
 *
 * `app.json` names it (`"screen": "screen/index.html"`). The page is ordinary HTML with one module
 * script and its stylesheets, all files of the folder:
 *
 *   <link rel="stylesheet" href="./screen.css">
 *   <script type="module" src="./screen.js"></script>
 *
 * The frame it runs in has no address its files could load from and no network
 * (`lib/sandbox/screen-sandbox.ts`), so the page is prepared here: each stylesheet is put in the
 * page, and the script and what it imports are planned as the engine's modules are (`./modules.ts`)
 * for the frame to load from blob URLs. Anything the page could not have loaded there is refused by
 * name, so a screen fails when it is opened with the reason, not later with a blank frame.
 *
 * The script reaches the project through the global `ctx`, the same shape as the engine's:
 * `ctx.read`, `ctx.list`, `ctx.asset`, and for a screen `ctx.document`, `ctx.theme`,
 * `ctx.on('changed' | 'document' | 'theme', fn)` and `ctx.select(ids)`.
 */

import type { FolderFile } from './context';
import type { AppManifest } from './manifest';
import { folderJoin, planModules, type ModulePlan } from './modules';

/** The page in the pieces the frame is assembled from, so nothing of the skill's comes before the frame's policy. */
export interface ScreenPage {
  /** The `<html>` element's attributes, written out. */
  htmlAttributes: string;
  /** What is inside `<head>`, stylesheets inlined, scripts taken out. */
  head: string;
  bodyAttributes: string;
  body: string;
}

export interface ScreenBuild {
  page: ScreenPage;
  plan: ModulePlan;
  /** The page's script in `plan.modules`. */
  entry: number;
}

export type ScreenResult = { ok: true; screen: ScreenBuild } | { ok: false; error: string };

const escapeAttribute = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** An element's attributes written out again, escaped, without event handlers. */
function attributesOf(el: Element): string {
  return Array.from(el.attributes)
    .filter((a) => /^[a-z][a-z0-9-]*$/i.test(a.name) && !/^on/i.test(a.name))
    .map((a) => ` ${a.name}="${escapeAttribute(a.value)}"`)
    .join('');
}

const isFolderRelative = (value: string) => !!value && !value.startsWith('/') && !/^[a-z][a-z0-9+.-]*:/i.test(value) && !value.startsWith('#');

/** Prepares the screen `manifest` names from the skill folder's `files`. */
export async function buildScreen(files: Map<string, FolderFile>, manifest: AppManifest): Promise<ScreenResult> {
  const fail = (error: string): ScreenResult => ({ ok: false, error });
  const pagePath = manifest.screen;
  if (!pagePath) return fail(`${manifest.name} has no screen: its app.json names none`);
  const pageFile = files.get(pagePath);
  if (!pageFile || typeof pageFile.content !== 'string') return fail(`${pagePath}, the screen app.json names, is not in the skill folder`);

  const doc = new DOMParser().parseFromString(pageFile.content, 'text/html');
  const textOf = (rel: string): string | null => {
    const f = files.get(rel);
    return f && typeof f.content === 'string' ? f.content : null;
  };

  let entryPath: string | null = null;
  for (const script of Array.from(doc.querySelectorAll('script'))) {
    const src = script.getAttribute('src') ?? '';
    if (script.getAttribute('type') !== 'module' || !src) {
      return fail(`${pagePath}: a screen's script is a module file of the skill folder: <script type="module" src="./screen.js"></script>. Inline and classic scripts do not run in the screen's frame.`);
    }
    if (!isFolderRelative(src)) return fail(`${pagePath}: the script \`${src}\` is not a file of the skill folder. Copy it into the folder and name it by a relative path.`);
    const target = folderJoin(pagePath, src.split(/[?#]/)[0]);
    if (target === null) return fail(`${pagePath}: the script \`${src}\` is outside the skill folder`);
    if (entryPath !== null) return fail(`${pagePath}: a screen has one module script; import the rest from ${entryPath}`);
    entryPath = target;
    script.remove();
  }
  if (entryPath === null) return fail(`${pagePath}: no script. A screen needs one: <script type="module" src="./screen.js"></script>`);

  for (const link of Array.from(doc.querySelectorAll('link'))) {
    const rel = (link.getAttribute('rel') ?? '').toLowerCase().split(/\s+/);
    const href = link.getAttribute('href') ?? '';
    if (!rel.includes('stylesheet')) {
      link.remove();
      continue;
    }
    if (!isFolderRelative(href)) return fail(`${pagePath}: the stylesheet \`${href}\` is not a file of the skill folder. Copy it into the folder and name it by a relative path.`);
    const target = folderJoin(pagePath, href.split(/[?#]/)[0]);
    const css = target === null ? null : textOf(target);
    if (css === null) return fail(`${pagePath}: the stylesheet \`${href}\` is not in the skill folder`);
    const style = doc.createElement('style');
    style.textContent = css;
    link.replaceWith(style);
  }
  // What would change where the page's addresses point, or send it elsewhere.
  for (const el of Array.from(doc.querySelectorAll('base, meta[http-equiv]'))) el.remove();

  const planned = await planModules(async (path) => textOf(path), entryPath, manifest.imports, "screen's script");
  if (!planned.ok) return fail(planned.error);

  return {
    ok: true,
    screen: {
      page: {
        htmlAttributes: attributesOf(doc.documentElement),
        head: doc.head.innerHTML,
        bodyAttributes: attributesOf(doc.body),
        body: doc.body.innerHTML,
      },
      plan: planned.plan,
      entry: planned.plan.entry,
    },
  };
}

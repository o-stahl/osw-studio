/**
 * How an engine's modules are loaded in its worker.
 *
 * The worker has no address its imports could resolve against, and no network: every module is
 * loaded from a blob URL the worker makes itself. So the host reads the engine and what it imports,
 * finds each import with the lexer the preview uses, and sends the sources cut at their imports,
 * dependencies first. The worker joins each source with the blob URLs of the modules it imports,
 * makes its blob URL, and goes on to the next.
 *
 * A skill's code imports only files in its own skill folder: `./x.js`, `../lib/y.js`, or a bare
 * name its `app.json` maps in `"imports"`. Anything else is refused by name before the code runs.
 * The screen's script is planned the same way (`./screen.ts`).
 */

import type { ImportSpecifier } from 'es-module-lexer/js';

/** A piece of a module's source: text, or the blob URL of module `module` (quoted for a dynamic import). */
export type ModuleChunk = string | { module: number; quoted: boolean };

export interface PlannedModule {
  /** The path inside the skill folder, for error messages. */
  path: string;
  chunks: ModuleChunk[];
}

export interface ModulePlan {
  /** Every module, each after the modules it imports. */
  modules: PlannedModule[];
  /** The engine's index in `modules`: the last. */
  entry: number;
}

export type PlanResult = { ok: true; plan: ModulePlan } | { ok: false; error: string };

/** A path inside the folder, from `from`'s folder: `./a.js` from `lib/b.js` is `lib/a.js`. Null when it leaves the folder. */
export function folderJoin(from: string, specifier: string): string | null {
  const parts = from.split('/').slice(0, -1);
  for (const segment of specifier.split('/')) {
    if (segment === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else if (segment && segment !== '.') {
      parts.push(segment);
    }
  }
  return parts.join('/');
}

/**
 * The plan for loading `entry`. `read` gives a file of the skill folder by its path inside the
 * folder, or null when there is none.
 */
export async function planModules(
  read: (path: string) => Promise<string | null>,
  entry: string,
  imports: Record<string, string>,
  /** What the entry is called when it is missing: the engine, or a screen's script. */
  what = 'engine',
): Promise<PlanResult> {
  let parse: (source: string) => readonly [readonly ImportSpecifier[], ...unknown[]];
  try {
    ({ parse } = await import('es-module-lexer/js'));
  } catch (err) {
    return { ok: false, error: `the module lexer did not load: ${err instanceof Error ? err.message : String(err)}` };
  }

  const modules: PlannedModule[] = [];
  const index = new Map<string, number>();
  const visiting: string[] = [];

  const visit = async (path: string, importer: string | null): Promise<string | null> => {
    if (index.has(path)) return null;
    const open = visiting.indexOf(path);
    if (open !== -1) {
      const circle = [...visiting.slice(open), path].join(' → ');
      return `these files import each other in a circle: ${circle}. A skill's files cannot.`;
    }
    const source = await read(path);
    if (source === null) {
      return importer ? `${importer} imports ${path}, which is not in the skill folder` : `the ${what} ${path} is not in the skill folder`;
    }

    let specifiers: readonly ImportSpecifier[];
    try {
      [specifiers] = parse(source);
    } catch (err) {
      const where = err && typeof err === 'object' && 'idx' in err ? ` at line ${source.slice(0, Number((err as { idx: number }).idx)).split('\n').length}` : '';
      return `${path} is not a JavaScript module the lexer can read${where}`;
    }

    visiting.push(path);
    const links: Array<{ s: number; e: number; target: string; quoted: boolean }> = [];
    for (const spec of specifiers) {
      // A computed dynamic import and `import.meta` have no value to resolve; they are left alone.
      if (spec.n === undefined) continue;
      const n = spec.n;
      let target: string | null;
      if (n.startsWith('./') || n.startsWith('../')) {
        target = folderJoin(path, n);
        if (target === null) return `${path} imports \`${n}\`, which is outside the skill folder`;
      } else if (Object.prototype.hasOwnProperty.call(imports, n)) {
        target = imports[n];
      } else if (/^[a-z][a-z0-9+.-]*:/i.test(n) || n.startsWith('/')) {
        return `${path} imports \`${n}\`. A skill's code imports only files in its own folder; copy the library into the folder and name it in app.json "imports".`;
      } else {
        return `${path} imports \`${n}\`, which app.json "imports" does not name`;
      }
      const failed = await visit(target, path);
      if (failed) return failed;
      // A static import's range is the text between its quotes; a dynamic import's is the whole literal.
      links.push({ s: spec.s, e: spec.e, target, quoted: spec.d > -1 });
    }
    visiting.pop();

    const chunks: ModuleChunk[] = [];
    let last = 0;
    for (const link of links) {
      chunks.push(source.slice(last, link.s), { module: index.get(link.target)!, quoted: link.quoted });
      last = link.e;
    }
    chunks.push(source.slice(last));
    index.set(path, modules.length);
    modules.push({ path, chunks: chunks.filter((c) => c !== '') });
    return null;
  };

  const failed = await visit(entry, null);
  if (failed) return { ok: false, error: failed };
  return { ok: true, plan: { modules, entry: index.get(entry)! } };
}

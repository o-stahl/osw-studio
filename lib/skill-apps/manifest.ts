/**
 * `app.json`: what OSW Studio reads to run a skill as an app.
 *
 * A skill folder with an `app.json` is an app: it adds one command to the shell, owns the documents
 * its globs match, and has an engine module that validates and checks them. The host does the
 * conventions every app shares (help, output shape, exit status), so the manifest says only what
 * differs: names, globs, and the verbs beyond `check`.
 */

import { isKnownShellCommand } from '@/lib/vfs/shell-commands';

export interface AppVerb {
  summary: string;
  example?: string;
  /** The verb writes a file: `optional` when `--out` may be given, `required` when it must. */
  out?: 'optional' | 'required';
  /** The verb's time limit in seconds, when the default is too short. */
  limit?: number;
}

export interface AppManifest {
  name: string;
  version: string;
  /** The shell command the app adds. */
  command: string;
  /** Globs over project paths: the documents the app owns. */
  documents: string[];
  /** The engine module, relative to the skill folder. */
  engine: string;
  /** Bare import names mapped to files in the folder, as an import map does. */
  imports: Record<string, string>;
  screen?: string;
  /** Verbs the engine provides. `check` is every app's and needs no entry, but may have one for its help. */
  verbs: Record<string, AppVerb>;
}

const KEYS = ['name', 'version', 'command', 'documents', 'engine', 'imports', 'screen', 'verbs'];
const VERB_KEYS = ['summary', 'example', 'out', 'limit'];
const NAME = /^[a-z][a-z0-9-]*$/;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/;

/** Verbs the host answers itself, which an engine may not define. */
export const HOST_VERBS = ['help', 'selection', 'open'] as const;

/** The longest a verb may run, in seconds. */
export const MAX_VERB_LIMIT = 600;

/** Commands that are the host's own, though not shell built-ins. */
/** Command names an app may not take, beyond the shell's own. */
export const RESERVED_COMMANDS = new Set(['skill', 'bash', 'sh']);

const quote = (names: readonly string[]) => names.map((n) => `"${n}"`).join(', ');

/** A path inside a skill folder, as `app.json` gives one: relative, without `..`. */
function isFolderPath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.startsWith('/') && !value.split('/').some((s) => s === '..' || s === '');
}

export type ManifestResult = { ok: true; manifest: AppManifest } | { ok: false; error: string };

/** Reads `text`, the `app.json` of the skill folder `/.skills/<folder>/`. */
export function parseAppManifest(text: string, folder: string): ManifestResult {
  const fail = (error: string): ManifestResult => ({ ok: false, error });
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return fail(`not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('app.json is an object');
  const o = raw as Record<string, unknown>;

  const unknown = Object.keys(o).filter((k) => !KEYS.includes(k));
  if (unknown.length) return fail(`unknown key ${quote(unknown)}; app.json has ${quote(KEYS)}`);

  if (o.name !== folder) return fail(`"name" is "${folder}", the folder's name`);
  if (typeof o.version !== 'string' || !VERSION.test(o.version)) return fail('"version" is a version number: "0.1.0"');

  if (typeof o.command !== 'string' || !NAME.test(o.command)) return fail('"command" is a lowercase name: "modeller"');
  if (isKnownShellCommand(o.command) || RESERVED_COMMANDS.has(o.command)) return fail(`"command": \`${o.command}\` is a built-in command; choose another name`);

  if (!Array.isArray(o.documents) || o.documents.length === 0 || !o.documents.every((g) => typeof g === 'string' && g.length > 0)) {
    return fail('"documents" lists the globs of the files the app owns: ["**/*.scene.json"]');
  }
  const documents = o.documents as string[];
  if (documents.some((g) => /^\/?\.(?:skills|server)\//.test(g))) return fail('"documents" cannot claim files in /.skills/ or /.server/');

  const engine = o.engine ?? 'engine.js';
  if (!isFolderPath(engine)) return fail('"engine" is a path inside the skill folder: "engine.js"');

  const imports: Record<string, string> = {};
  if (o.imports !== undefined) {
    if (!o.imports || typeof o.imports !== 'object' || Array.isArray(o.imports)) return fail('"imports" maps names to files: { "three": "lib/three.module.js" }');
    for (const [k, v] of Object.entries(o.imports as Record<string, unknown>)) {
      if (!isFolderPath(v)) return fail(`"imports": "${k}" names a path inside the skill folder`);
      imports[k] = v;
    }
  }

  if (o.screen !== undefined && !isFolderPath(o.screen)) return fail('"screen" is a path inside the skill folder: "screen/index.html"');

  const verbs: Record<string, AppVerb> = {};
  if (o.verbs !== undefined) {
    if (!o.verbs || typeof o.verbs !== 'object' || Array.isArray(o.verbs)) return fail('"verbs" is an object: { "show": { "summary": "..." } }');
    for (const [name, value] of Object.entries(o.verbs as Record<string, unknown>)) {
      if (!NAME.test(name)) return fail(`verb "${name}": a lowercase name`);
      if ((HOST_VERBS as readonly string[]).includes(name)) return fail(`verb "${name}" is answered by OSW Studio; an app cannot define it`);
      if (!value || typeof value !== 'object' || Array.isArray(value)) return fail(`verb "${name}" is an object with a "summary"`);
      const v = value as Record<string, unknown>;
      const extra = Object.keys(v).filter((k) => !VERB_KEYS.includes(k));
      if (extra.length) return fail(`verb "${name}": unknown key ${quote(extra)}; a verb has ${quote(VERB_KEYS)}`);
      if (typeof v.summary !== 'string' || !v.summary.trim()) return fail(`verb "${name}" needs a "summary"`);
      if (v.example !== undefined && typeof v.example !== 'string') return fail(`verb "${name}": "example" is a command line`);
      if (v.out !== undefined && v.out !== 'optional' && v.out !== 'required') return fail(`verb "${name}": "out" is "optional" or "required"`);
      if (v.limit !== undefined && (typeof v.limit !== 'number' || !(v.limit > 0) || v.limit > MAX_VERB_LIMIT)) {
        return fail(`verb "${name}": "limit" is seconds, at most ${MAX_VERB_LIMIT}`);
      }
      if (name === 'check' && (v.out !== undefined || v.limit !== undefined)) return fail('verb "check" takes only "summary" and "example"');
      verbs[name] = {
        summary: v.summary.trim(),
        ...(v.example !== undefined ? { example: v.example as string } : {}),
        ...(v.out !== undefined ? { out: v.out as 'optional' | 'required' } : {}),
        ...(v.limit !== undefined ? { limit: v.limit as number } : {}),
      };
    }
  }

  return {
    ok: true,
    manifest: {
      name: o.name,
      version: o.version,
      command: o.command,
      documents,
      engine,
      imports,
      ...(o.screen !== undefined ? { screen: o.screen as string } : {}),
      verbs,
    },
  };
}

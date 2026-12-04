/**
 * The skills that ship with OSW Studio: static files under `/skill-apps/<name>/`
 * (`public/skill-apps/`), listed in `/skill-apps/index.json`. Fetched when a project first uses
 * one and kept for the session. A project uses one by pinning it (`./pins.ts`).
 *
 * A tab fetches them; the server (server runs, MCP) reads the same files from disk
 * (`./library-disk.ts`).
 */

export interface LibrarySkill {
  name: string;
  version: string;
  description: string;
  /** Paths inside the skill's folder. */
  files: string[];
}

const BASE = '/skill-apps';
/** A skill's files kept as text; the rest are bytes. */
export const TEXT = /\.(?:js|mjs|json|md|txt|css|html|svg|csv)$/i;
const VERSION = /^\d+\.\d+\.\d+$/;

let index: Promise<Map<string, LibrarySkill>> | null = null;
const contents = new Map<string, Promise<Map<string, string | ArrayBuffer>>>();

const onServer = () => typeof window === 'undefined';

/** A library file, by its path under `/skill-apps/`. `version` keeps a tab's cached copy apart from the next version's. */
async function readFile(rel: string, as: 'text' | 'bytes', version?: string): Promise<string | ArrayBuffer> {
  if (onServer()) {
    const { readLibraryFile } = await import('./library-disk');
    return readLibraryFile(rel, as);
  }
  const res = await fetch(`${BASE}/${rel}${version ? `?v=${version}` : ''}`, version ? {} : { cache: 'no-cache' });
  if (!res.ok) throw new Error(rel === 'index.json' ? `the skill library did not answer (${res.status})` : `the skill library has no ${rel} (${res.status})`);
  return as === 'text' ? res.text() : res.arrayBuffer();
}

async function fetchIndex(): Promise<Map<string, LibrarySkill>> {
  const raw = JSON.parse((await readFile('index.json', 'text')) as string) as Record<string, Partial<LibrarySkill>>;
  const out = new Map<string, LibrarySkill>();
  for (const [name, s] of Object.entries(raw ?? {})) {
    if (!/^[a-z][a-z0-9-]*$/.test(name) || typeof s?.version !== 'string' || !VERSION.test(s.version) || !Array.isArray(s.files)) continue;
    const files = s.files.filter((f): f is string => typeof f === 'string' && !f.startsWith('/') && !f.split('/').includes('..'));
    out.set(name, { name, version: s.version, description: typeof s.description === 'string' ? s.description : '', files });
  }
  return out;
}

/** The skills OSW Studio ships, by name. */
export function libraryIndex(): Promise<Map<string, LibrarySkill>> {
  if (!index) {
    index = fetchIndex();
    // A failed fetch is tried again next time rather than remembered.
    index.catch(() => { index = null; });
  }
  return index;
}

/** A shipped skill's files, path inside its folder → text, or bytes for anything that is not text. */
export function libraryFiles(skill: LibrarySkill): Promise<Map<string, string | ArrayBuffer>> {
  const key = `${skill.name}@${skill.version}`;
  let files = contents.get(key);
  if (!files) {
    files = (async () => {
      const read = await Promise.all(skill.files.map((rel) => readFile(`${skill.name}/${rel}`, TEXT.test(rel) ? 'text' : 'bytes', skill.version)));
      // In the index's order, not the order the fetches finish, so listings are the same everywhere.
      return new Map(skill.files.map((rel, i) => [rel, read[i]]));
    })();
    contents.set(key, files);
    files.catch(() => contents.delete(key));
  }
  return files;
}

/** -1, 0 or 1 as version `a` is older than, the same as, or newer than `b`. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0) ? -1 : 1;
  return 0;
}

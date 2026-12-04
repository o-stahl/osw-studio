/**
 * The built-in skills a project uses, pinned in `/.skills.json`: `{ "modeller": "0.1.0" }`.
 *
 * A pinned skill is shown read-only at `/.skills/<name>/` from the library and never stored, so the
 * project and its checkpoints stay small however large the skill is, and an update is a one-line
 * change a checkpoint can undo. A pin resolves to the version this OSW Studio ships, which reads
 * documents older versions made. A local folder of the same name wins over a pin.
 */

import type { VirtualFileSystem } from '@/lib/vfs';
import { asText } from '@/lib/vfs/as-text';
import { compareVersions, libraryFiles, libraryIndex } from './library';

export const PINS_PATH = '/.skills.json';

export type Pins = Record<string, string>;

const NAME = /^[a-z][a-z0-9-]*$/;
const VERSION = /^\d+\.\d+\.\d+$/;

/** The project's pins, and what is wrong with the file when it cannot be read. */
export async function readPins(vfs: VirtualFileSystem, projectId: string): Promise<{ pins: Pins; text: string | null; error?: string }> {
  let text: string;
  try {
    if (!(await vfs.fileExists(projectId, PINS_PATH))) return { pins: {}, text: null };
    text = asText((await vfs.readFile(projectId, PINS_PATH)).content);
  } catch {
    return { pins: {}, text: null };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { pins: {}, text, error: `${PINS_PATH} is not JSON; it lists skills by name and version: { "modeller": "0.1.0" }` };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { pins: {}, text, error: `${PINS_PATH} lists skills by name and version: { "modeller": "0.1.0" }` };
  }
  const pins: Pins = {};
  for (const [name, version] of Object.entries(raw)) {
    if (!NAME.test(name) || typeof version !== 'string' || !VERSION.test(version)) {
      return { pins: {}, text, error: `${PINS_PATH}: "${name}": ${JSON.stringify(version)} is not a skill name and a version such as "0.1.0"` };
    }
    pins[name] = version;
  }
  return { pins, text };
}

/** Writes the pins, names in order; with none left the file goes. */
export async function writePins(vfs: VirtualFileSystem, projectId: string, pins: Pins): Promise<void> {
  const names = Object.keys(pins).sort();
  const exists = await vfs.fileExists(projectId, PINS_PATH);
  if (names.length === 0) {
    if (exists) await vfs.deleteFile(projectId, PINS_PATH);
    return;
  }
  const text = `${JSON.stringify(Object.fromEntries(names.map((n) => [n, pins[n]])), null, 2)}\n`;
  if (exists) await vfs.updateFile(projectId, PINS_PATH, text);
  else await vfs.createFile(projectId, PINS_PATH, text);
}

/** The names of skill folders stored in the project (local skills). */
export async function localSkillNames(vfs: VirtualFileSystem, projectId: string): Promise<Set<string>> {
  const names = new Set<string>();
  for (const path of await vfs.listFilePaths(projectId)) {
    const m = /^\/\.skills\/([^/]+)\//.exec(path);
    if (m) names.add(m[1]);
  }
  return names;
}

/** Stops showing the project's pinned skills; the next `ensurePinnedMounts` shows them again. */
export function forgetPinnedMounts(vfs: VirtualFileSystem, projectId: string): void {
  mounted.get(vfs)?.delete(projectId);
  if (typeof vfs.mountPinnedSkills === 'function') vfs.mountPinnedSkills(projectId, []);
}

interface Mounted {
  signature: string;
  problems: string[];
}
/**
 * What each file system shows, by project. A tab has one file system; the server makes one per run
 * and per MCP call, and each shows the pins itself.
 */
const mounted = new WeakMap<VirtualFileSystem, Map<string, Mounted>>();

/**
 * Shows the project's pinned skills at `/.skills/<name>/`, unless what is pinned and what is local
 * are as they were when they were last shown. Returns what could not be shown, and why.
 */
export async function ensurePinnedMounts(vfs: VirtualFileSystem, projectId: string): Promise<string[]> {
  if (typeof vfs.mountPinnedSkills !== 'function') return [];
  const { pins, text, error } = await readPins(vfs, projectId);
  const local = await localSkillNames(vfs, projectId);
  const signature = `${text ?? ''}\u0000${[...local].sort().join(',')}`;
  let shown = mounted.get(vfs);
  if (!shown) mounted.set(vfs, (shown = new Map()));
  const last = shown.get(projectId);
  if (last && last.signature === signature) return last.problems;

  const problems: string[] = error ? [error] : [];
  const files: Array<{ skill: string; path: string; content: string | ArrayBuffer }> = [];
  const pinned = Object.entries(pins).filter(([name]) => !local.has(name));
  if (pinned.length > 0) {
    let library: Awaited<ReturnType<typeof libraryIndex>>;
    try {
      library = await libraryIndex();
    } catch (e) {
      return [`the skill library could not be read: ${e instanceof Error ? e.message : String(e)}`];
    }
    for (const [name, version] of pinned) {
      const skill = library.get(name);
      if (!skill) {
        problems.push(`${PINS_PATH} pins \`${name}\`, which this OSW Studio does not have${library.size ? `; it has ${[...library.keys()].map((n) => `\`${n}\``).join(', ')}` : ''}`);
        continue;
      }
      if (compareVersions(version, skill.version) > 0) problems.push(`made with ${name} ${version}; this OSW Studio has ${skill.version}`);
      try {
        for (const [rel, content] of await libraryFiles(skill)) files.push({ skill: name, path: `/.skills/${name}/${rel}`, content });
      } catch (e) {
        problems.push(`${name} could not be loaded: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  vfs.mountPinnedSkills(projectId, files);
  shown.set(projectId, { signature, problems });
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('filesChanged'));
  return problems;
}

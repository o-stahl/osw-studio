/**
 * The apps in a project: skill folders under `/.skills/<name>/` that have an `app.json`.
 *
 * A folder there is either ordinary project files (a local skill) or a built-in skill the project
 * pins in `/.skills.json`, shown read-only from the library (`./pins.ts`). Nothing is cached: a
 * command reads the manifests when it runs, so an edit to `app.json` takes effect on the next one.
 */

import type { VirtualFileSystem } from '@/lib/vfs';
import { asText } from '@/lib/vfs/as-text';
import { pathMatcher } from '@/lib/vfs/shell/commands/search-shared';
import { parseAppManifest, type AppManifest } from './manifest';
import { ensurePinnedMounts } from './pins';

export const SKILLS_ROOT = '/.skills/';

const APP_JSON = /^\/\.skills\/([^/]+)\/app\.json$/;

export interface ProjectApp {
  /** The skill folder, with a trailing slash: `/.skills/modeller/`. */
  folder: string;
  manifest: AppManifest;
  /** The description from the folder's SKILL.md, or empty. */
  description: string;
}

export interface ProjectApps {
  apps: ProjectApp[];
  /** Folders whose app.json cannot be used, and pins that cannot be shown, each with why. */
  problems: string[];
}

/** The project's stored paths and the paths of the skills it pins, which are shown and never stored. */
export async function skillPaths(vfs: VirtualFileSystem, projectId: string): Promise<string[]> {
  const stored = await vfs.listFilePaths(projectId);
  const pinned = typeof vfs.pinnedSkillPaths === 'function' ? vfs.pinnedSkillPaths(projectId) : [];
  return pinned.length ? [...stored, ...pinned] : stored;
}

/** The `description:` in a SKILL.md's front matter, or empty. */
export function descriptionOf(skillMd: string): string {
  const front = /^---\s*\n([\s\S]*?)\n---/.exec(skillMd);
  const line = front ? /^description:\s*(.+)$/m.exec(front[1]) : null;
  return line ? line[1].trim().replace(/^(['"])(.*)\1$/, '$2') : '';
}

export async function listProjectApps(vfs: VirtualFileSystem, projectId: string): Promise<ProjectApps> {
  const problems: string[] = await ensurePinnedMounts(vfs, projectId);
  const paths = await skillPaths(vfs, projectId);
  const apps: ProjectApp[] = [];
  const commands = new Map<string, string>();
  for (const path of paths.filter((p) => APP_JSON.test(p)).sort()) {
    const name = APP_JSON.exec(path)![1];
    const folder = `${SKILLS_ROOT}${name}/`;
    let text: string;
    try {
      text = asText((await vfs.readFile(projectId, path)).content);
    } catch {
      continue;
    }
    const parsed = parseAppManifest(text, name);
    if (!parsed.ok) {
      problems.push(`${path}: ${parsed.error}`);
      continue;
    }
    const taken = commands.get(parsed.manifest.command);
    if (taken) {
      problems.push(`${path}: the command \`${parsed.manifest.command}\` is already ${taken}'s`);
      continue;
    }
    commands.set(parsed.manifest.command, folder);
    let description = '';
    try {
      description = descriptionOf(asText((await vfs.readFile(projectId, `${folder}SKILL.md`)).content));
    } catch {
      // A skill without SKILL.md still runs; the prompt just has nothing to say about it.
    }
    apps.push({ folder, manifest: parsed.manifest, description });
  }
  return { apps, problems };
}

/** Whether `path` is a document `app` owns. Skill folders and `/.server/` are never documents. */
export function owns(app: ProjectApp, path: string): boolean {
  if (path.startsWith(SKILLS_ROOT) || path.startsWith('/.server/')) return false;
  return app.manifest.documents.some((glob) => pathMatcher(glob)(path));
}

/** The documents `app` owns among `paths`, sorted. */
export function documentsOf(app: ProjectApp, paths: readonly string[]): string[] {
  return paths.filter((p) => owns(app, p)).sort();
}

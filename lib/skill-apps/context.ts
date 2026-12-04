/**
 * What an app's code may read: `ctx.read`, `ctx.list` and `ctx.asset`, answered the same way for the
 * engine (in its worker) and the screen (in its frame). Project files, the project's paths, and
 * files of the skill's own folder. `/.server/` is never readable.
 */

import type { VirtualFileSystem } from '@/lib/vfs';
import { pathMatcher } from '@/lib/vfs/shell/commands/search-shared';
import { normalizePath } from '@/lib/vfs/shell/paths';
import { skillPaths } from './registry';

/** A file as `ctx.read` and `ctx.asset` give it. */
export interface FileReply {
  path: string;
  text?: string;
  bytes?: ArrayBuffer;
  /** Changes whenever the file does, for the caller's own caching. */
  version: number;
}

export interface FolderFile {
  content: string | ArrayBuffer;
  updatedAt: unknown;
  size: number;
}

export function versionOf(updatedAt: unknown): number {
  return updatedAt instanceof Date ? updatedAt.getTime() : typeof updatedAt === 'number' ? updatedAt : 0;
}

function reply(path: string, content: string | ArrayBuffer, updatedAt: unknown): FileReply {
  const version = versionOf(updatedAt);
  return typeof content === 'string' ? { path, text: content, version } : { path, bytes: content.slice(0), version };
}

/** A skill folder's files, by their path inside the folder. */
export async function folderFiles(vfs: VirtualFileSystem, projectId: string, folder: string): Promise<Map<string, FolderFile>> {
  const paths = (await skillPaths(vfs, projectId)).filter((p) => p.startsWith(folder)).sort();
  const files = new Map<string, FolderFile>();
  for (const path of paths) {
    try {
      const f = await vfs.readFile(projectId, path);
      files.set(path.slice(folder.length), { content: f.content, updatedAt: f.updatedAt, size: f.size });
    } catch {
      // Gone between the listing and the read: as if it had never been listed.
    }
  }
  return files;
}

/** What changes when any file of the folder does. */
export function signatureOf(files: Map<string, FolderFile>): string {
  return [...files].map(([p, f]) => `${p}:${f.size}:${f.updatedAt instanceof Date ? f.updatedAt.getTime() : String(f.updatedAt)}`).join('|');
}

/**
 * Answers one `ctx` call. `onRead` is told each project path read, so a later write to it can be
 * traced to whoever read it.
 */
export async function answerContext(
  vfs: VirtualFileSystem,
  projectId: string,
  folder: string,
  files: Map<string, FolderFile>,
  op: string,
  args: unknown[],
  onRead?: (path: string, version: number | null) => void,
): Promise<unknown> {
  const arg = typeof args[0] === 'string' ? args[0] : '';
  if (op === 'read') {
    const path = normalizePath(arg);
    if (!path || path === '/') throw new Error(`ctx.read: "${arg}" is not a file path`);
    if (path.startsWith('/.server/')) throw new Error(`ctx.read: ${path} is not readable by an app`);
    let f;
    try {
      f = await vfs.readFile(projectId, path);
    } catch {
      onRead?.(path, null);
      throw new Error(`ctx.read: no file ${path}`);
    }
    onRead?.(path, versionOf(f.updatedAt));
    return reply(path, f.content, f.updatedAt);
  }
  if (op === 'list') {
    if (!arg) throw new Error('ctx.list: give a glob, such as "**/*.scene.json"');
    const match = pathMatcher(arg);
    return (await vfs.listFilePaths(projectId)).filter((p) => !p.startsWith('/.server/') && match(p)).sort();
  }
  if (op === 'asset') {
    const rel = arg.replace(/^\.?\//, '');
    const f = files.get(rel);
    if (!f || rel.split('/').includes('..')) throw new Error(`ctx.asset: no file ${rel} in ${folder}`);
    return reply(`${folder}${rel}`, f.content, f.updatedAt);
  }
  throw new Error(`ctx.${op} does not exist`);
}

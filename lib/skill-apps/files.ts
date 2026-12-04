/** Writing a file an app or the `skill` command made, and saying where it landed. */

import type { VirtualFileSystem } from '@/lib/vfs';
import { ensureDirectory } from '@/lib/vfs/shell/runtime';

/** Writes `content` at `path`, making its folder, replacing what is there. */
export async function writeOut(vfs: VirtualFileSystem, projectId: string, path: string, content: string | ArrayBuffer): Promise<void> {
  const dir = path.slice(0, path.lastIndexOf('/')) || '/';
  if (dir !== '/') await ensureDirectory(vfs, projectId, dir);
  if (await vfs.fileExists(projectId, path)) await vfs.updateFile(projectId, path, content);
  else await vfs.createFile(projectId, path, content);
}

/** The line saying a file in a dot-folder is not published, or null. */
export function dotFolderNote(path: string): string | null {
  const top = path.split('/').filter(Boolean)[0];
  return top?.startsWith('.') ? `/${top}/ is a dot-folder, so ${path} is left out of the published site.` : null;
}

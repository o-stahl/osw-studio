import type { VirtualFileSystem } from '@/lib/vfs';
import { normalizePath } from '@/lib/vfs/shell/paths';

/**
 * A script is given the project's text files only (`script-runner.ts`), so one that opens a
 * picture, a model or another binary file fails as if the file were not there. When a failed
 * script's output names a missing file that the project does have, as a binary file, the reply says
 * so: otherwise the next attempt is another way of opening the same file.
 */

/** Python: `No such file or directory: '/a.stl'`. Lua and the shell's way: `/a.stl: No such file or directory`. */
const MISSING = /No such file or directory: ['"]([^'"\n]+)['"]|((?:\.{0,2}\/)?[\w.\-/]+\.[A-Za-z0-9]+): No such file or directory/g;
const MOST = 5;
const LINE = 500;

export async function binaryFileNote(vfs: VirtualFileSystem, projectId: string, output: string): Promise<string> {
  const named = new Set<string>();
  // Only the lines that say so, and only their ends: the pattern backtracks over a long run of
  // path-like characters, and a script's output can be a long base64 line.
  const lines = output.split('\n').filter((l) => l.includes('No such file or directory')).map((l) => l.slice(-LINE));
  for (const line of lines) {
    for (const m of line.matchAll(MISSING)) {
      const path = normalizePath(m[1] ?? m[2]);
      if (path) named.add(path);
    }
    if (named.size >= MOST) break;
  }
  const binary: string[] = [];
  for (const path of named) {
    try {
      if (typeof (await vfs.readFile(projectId, path)).content !== 'string') binary.push(path);
    } catch {
      // Not in the project either: the script's own message is the whole story.
    }
  }
  if (binary.length === 0) return '';
  const one = binary.length === 1;
  return `\n\n(note: a script is given the project's text files only. ${binary.join(', ')} ${one ? 'is a binary file' : 'are binary files'}, so a script cannot open ${one ? 'it' : 'them'}.)`;
}

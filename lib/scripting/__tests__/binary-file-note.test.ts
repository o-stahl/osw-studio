import { describe, it, expect } from 'vitest';
import type { VirtualFileSystem } from '@/lib/vfs';
import { binaryFileNote } from '../binary-file-note';

/**
 * A script gets the project's text files only. In a test with six models, two of them tried to
 * check an exported model by opening it from Python, Lua and Node, one way after another, and
 * every failure read as if the file were not there. The reply now says why.
 */

const files: Record<string, string | ArrayBuffer> = {
  '/print/table.stl': new ArrayBuffer(84),
  '/models/dining.glb': new ArrayBuffer(12),
  '/data/rows.csv': 'a,b\n1,2\n',
};
const vfs = {
  readFile: async (_: string, path: string) => {
    if (!(path in files)) throw new Error(`File not found: ${path}`);
    return { path, content: files[path] };
  },
} as unknown as VirtualFileSystem;
const note = (output: string) => binaryFileNote(vfs, 'p', output);

const PYTHON = (path: string) => `[stderr] PythonError: Traceback (most recent call last):\n  File "<exec>", line 3, in <module>\nFileNotFoundError: [Errno 44] No such file or directory: '${path}'`;
const ONE = "\n\n(note: a script is given the project's text files only. /print/table.stl is a binary file, so a script cannot open it.)";

describe('a script that could not open a file', () => {
  it('reads a long output quickly: a base64 line before the message does not slow it', async () => {
    const output = `${'Ab3/'.repeat(50000)}\n${'x/'.repeat(100000)}: No such file or directory\n${PYTHON('/print/table.stl')}`;
    const started = Date.now();
    expect(await note(output)).toBe(ONE);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('finds the message at the end of a long line, after whatever the script printed before it', async () => {
    expect(await note(`${'x'.repeat(2000)} ${PYTHON('/print/table.stl').split('\n').pop()}`)).toBe(ONE);
  });

  it('is told when the file is in the project and binary: Python\'s message and Lua\'s', async () => {
    expect(await note(PYTHON('/print/table.stl'))).toBe(ONE);
    expect(await note('[stderr] Error: [string "local f=assert(io.open("/print/table.stl","rb..."]:1: /print/table.stl: No such file or directory')).toBe(ONE);
  });

  it('reads a path given without its leading slash, or from the current folder', async () => {
    expect(await note(PYTHON('print/table.stl'))).toBe(ONE);
    expect(await note(PYTHON('./print/table.stl'))).toBe(ONE);
  });

  it('names each file once when a script tried several', async () => {
    expect(await note(`${PYTHON('/print/table.stl')}\n${PYTHON('/models/dining.glb')}\n${PYTHON('/print/table.stl')}`))
      .toBe("\n\n(note: a script is given the project's text files only. /print/table.stl, /models/dining.glb are binary files, so a script cannot open them.)");
  });

  it('says nothing when the file is text (the script had it), is not in the project, or nothing is missing', async () => {
    expect(await note(PYTHON('/data/rows.csv'))).toBe('');
    expect(await note(PYTHON('/nowhere/x.stl'))).toBe('');
    expect(await note('ZeroDivisionError: division by zero')).toBe('');
    expect(await note('')).toBe('');
  });
});

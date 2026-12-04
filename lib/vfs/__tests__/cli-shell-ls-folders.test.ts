import { describe, it, expect, vi, beforeEach } from 'vitest';

const paths = ['/a/top.txt', '/a/b/deep.txt', '/a/b/c/deeper.txt', '/index.html'];
const mockVfs = {
  init: vi.fn(),
  readFile: vi.fn(async (_: string, p: string) => { throw new Error(`File not found: ${p}`); }),
  listDirectory: vi.fn(async (_: string, dir: string) => {
    const prefix = dir.endsWith('/') ? dir : `${dir}/`;
    return paths.filter((p) => dir === '/' || (p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))).map((path) => ({ path, size: 1 }));
  }),
  getAllFilesAndDirectories: vi.fn(async () => [
    ...paths.map((path) => ({ path, type: 'text' })),
    { path: '/a/empty', type: 'directory' },
  ]),
};

vi.mock('@/lib/vfs', () => ({ getActiveVFS: () => mockVfs, vfs: mockVfs }));

async function ls(...args: string[]) {
  const { vfsShell } = await import('../cli-shell');
  return vfsShell.execute('test', ['ls', ...args]);
}

beforeEach(() => vi.clearAllMocks());

describe('ls of a folder', () => {
  it('lists its subfolders with a trailing slash, as well as its files', async () => {
    const r = await ls('/a');
    expect(r.stdout?.split('\n')).toEqual(['/a/b/', '/a/empty/', '/a/top.txt']);
  });

  it('keeps the root listing of every file', async () => {
    const r = await ls('/');
    expect(r.stdout?.split('\n')).toEqual(['/a/b/c/deeper.txt', '/a/b/deep.txt', '/a/top.txt', '/index.html']);
  });
});

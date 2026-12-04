import { readFileSync, readdirSync, statSync } from 'fs';
import path from 'path';
import type { VirtualFileSystem } from '@/lib/vfs';

export const MODELLER_DIR = path.resolve(__dirname, '../../../public/skill-apps/modeller');

/** The modeller skill's files as a project holds them under `/.skills/modeller/`. */
export function modellerFiles(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full, `${rel}${name}/`);
      else out[`/.skills/modeller/${rel}${name}`] = readFileSync(full, 'utf8');
    }
  };
  walk(MODELLER_DIR, '');
  return out;
}

export function modellerFile(rel: string): string {
  return readFileSync(path.join(MODELLER_DIR, rel), 'utf8');
}

/**
 * A dining scene for tests that pin line numbers and counts: a copy of the modeller's example as it
 * was, kept here so a change to the shipped example does not move them.
 */
export const DINING_SCENE = `{
  "format": "scene/1",
  "materials": {
    "oak":   { "color": "#9a6b3f", "roughness": 0.6 },
    "linen": { "color": "#e8e2d6" },
    "glaze": { "color": "#f4f1ea", "roughness": 0.2 }
  },
  "objects": [
    { "id": "rug", "shape": "box", "size": [2.4, 0.01, 1.7], "at": [0, 0, 0], "material": "linen" },
    { "id": "table", "on": "rug", "material": "oak", "parts": [
      { "id": "top",   "shape": "box", "size": [1.6, 0.04, 0.9],   "at": [0, 0.71, 0] },
      { "id": "leg-1", "shape": "box", "size": [0.06, 0.71, 0.06], "at": [-0.74, 0, -0.39] },
      { "id": "leg-2", "shape": "box", "size": [0.06, 0.71, 0.06], "at": [0.74, 0, -0.39] },
      { "id": "leg-3", "shape": "box", "size": [0.06, 0.71, 0.06], "at": [-0.74, 0, 0.39] },
      { "id": "leg-4", "shape": "box", "size": [0.06, 0.71, 0.06], "at": [0.74, 0, 0.39] }
    ] },
    { "id": "plate", "shape": "cylinder", "radius": 0.13, "height": 0.02, "on": "table", "at": [0.3, 0.1], "material": "glaze" },
    { "id": "mug", "shape": "cylinder", "radius": 0.04, "height": 0.1, "on": "table", "at": [0.55, 0.25], "material": "glaze" },
    { "id": "fruit", "shape": "sphere", "radius": 0.04, "on": "plate", "material": "oak" }
  ]
}
`;

/** A project in memory with the parts of the VFS the shell and the app host use. */
export function memoryVfs(initial: Record<string, string>) {
  const files = new Map(Object.entries(initial));
  const stamp = new Map<string, number>();
  let clock = 1;
  for (const p of files.keys()) stamp.set(p, clock++);
  const vfs = {
    files,
    init: async () => {},
    listFilePaths: async () => [...files.keys()],
    readFile: async (_: string, p: string) => {
      if (!files.has(p)) throw new Error(`File not found: ${p}`);
      const content = files.get(p)!;
      return { path: p, content, size: content.length, updatedAt: new Date(stamp.get(p)!) };
    },
    fileExists: async (_: string, p: string) => files.has(p),
    createFile: async (_: string, p: string, content: string) => {
      files.set(p, content);
      stamp.set(p, clock++);
      return { path: p, content };
    },
    updateFile: async (_: string, p: string, content: string) => {
      files.set(p, content);
      stamp.set(p, clock++);
      return { path: p, content };
    },
    getAllFilesAndDirectories: async () => [...files.keys()].map((p) => ({ path: p, type: 'file' })),
    listDirectory: async () => [...files.entries()].map(([p, content]) => ({ path: p, content })),
  };
  return vfs as typeof vfs & VirtualFileSystem;
}

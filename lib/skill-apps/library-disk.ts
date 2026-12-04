/**
 * The skill library read from disk, for the server (server runs, MCP), which has no page to fetch
 * it from. The files are the ones the app serves at `/skill-apps/`: `public/skill-apps/` under the
 * working folder, which is the project in development, `.next/standalone` in a standalone build
 * (the deploy puts `public` there) and the app folder in the desktop app.
 */

import { promises as fs } from 'fs';
import path from 'path';

const root = () => path.join(process.cwd(), 'public', 'skill-apps');

/** A library file by its path under `/skill-apps/`: text, or bytes for anything that is not text. */
export async function readLibraryFile(rel: string, as: 'text' | 'bytes'): Promise<string | ArrayBuffer> {
  const base = root();
  const full = path.resolve(base, rel);
  if (!full.startsWith(base + path.sep)) throw new Error(`${rel} is not a path in the skill library`);
  if (as === 'text') return fs.readFile(full, 'utf8');
  const bytes = await fs.readFile(full);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

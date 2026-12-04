/**
 * What an engine returns, read field by field. An engine is skill code: its replies are rebuilt
 * from the fields the host expects, cut to sizes the host prints, and anything else is dropped.
 * A reply that is not the expected shape comes back as a sentence saying so, for whoever is
 * writing the skill.
 */

export interface DocumentError {
  line: number;
  text: string;
  valid?: string[];
}

export interface Finding {
  id: string;
  level: 'problem' | 'note';
  code?: string;
  text: string;
  hint?: string;
}

export interface CheckReply {
  findings: Finding[];
  /** What was checked, for a clean result: "14 objects". */
  summary?: string;
}

/** A picture a verb made: to the model, or saved with `--out`. */
export interface ImageReply {
  image: Uint8Array;
  type: string;
  width: number;
  height: number;
  /** What it shows: "the scene from the front right". */
  caption: string;
}

/** A file a verb made, saved with `--out`. */
export interface FileReply {
  file: { type: string; bytes: Uint8Array };
  /** What it holds: "the scene: 9 meshes, metres, y up". */
  caption: string;
}

export type VerbReply = { lines: string[] } | { error: string } | ImageReply | FileReply;

/** The largest picture or file an engine may hand back. */
export const MAX_PRODUCT_BYTES = 64 * 1024 * 1024;

const MAX_ITEMS = 5000;
const MAX_TEXT = 1000;

const text = (v: unknown, max = MAX_TEXT): string | null => (typeof v === 'string' ? v.slice(0, max) : null);

export function readErrors(value: unknown): DocumentError[] | string {
  if (!Array.isArray(value)) return 'validate() returns a list of errors, [] when there are none';
  const out: DocumentError[] = [];
  for (const item of value.slice(0, MAX_ITEMS)) {
    const e = item as Record<string, unknown> | null;
    const t = e && text(e.text);
    if (!e || typeof e !== 'object' || !t || !Number.isInteger(e.line) || (e.line as number) < 1) {
      return 'each error from validate() is { line, text }, with line counted from 1';
    }
    const valid = Array.isArray(e.valid) ? e.valid.filter((x): x is string => typeof x === 'string').slice(0, 100).map((x) => x.slice(0, 200)) : undefined;
    out.push({ line: e.line as number, text: t, ...(valid ? { valid } : {}) });
  }
  return out;
}

export function readCheck(value: unknown): CheckReply | string {
  const raw = Array.isArray(value) ? { findings: value } : value;
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { findings?: unknown }).findings)) {
    return 'check() returns { findings: [...], summary } or a list of findings';
  }
  const r = raw as { findings: unknown[]; summary?: unknown };
  const findings: Finding[] = [];
  for (const item of r.findings.slice(0, MAX_ITEMS)) {
    const f = item as Record<string, unknown> | null;
    const id = f && text(f.id, 200);
    const t = f && text(f.text);
    if (!f || typeof f !== 'object' || id === null || !t || (f.level !== 'problem' && f.level !== 'note')) {
      return "each finding from check() is { id, level: 'problem' | 'note', text, hint? }";
    }
    const code = text(f.code, 100);
    const hint = text(f.hint);
    findings.push({ id, level: f.level, ...(code ? { code } : {}), text: t, ...(hint ? { hint } : {}) });
  }
  const summary = text(r.summary, 200);
  return { findings, ...(summary ? { summary } : {}) };
}

const bytesOf = (v: unknown): Uint8Array | null =>
  v instanceof Uint8Array ? v : v instanceof ArrayBuffer ? new Uint8Array(v) : null;

const MEDIA_TYPE = /^[a-z]+\/[a-z0-9.+-]+$/;

export function readVerb(value: unknown, verb: string): VerbReply | string {
  if (!value || typeof value !== 'object') return `${verb}() returns { lines: [...] } or { error }`;
  const v = value as Record<string, unknown>;
  const error = text(v.error);
  if (error) return { error };
  if (v.image !== undefined) {
    const image = bytesOf(v.image);
    const type = text(v.type, 100);
    const ok = image && type && MEDIA_TYPE.test(type) && Number.isInteger(v.width) && Number.isInteger(v.height) && (v.width as number) > 0 && (v.height as number) > 0;
    if (!ok) return `${verb}() returns a picture as { image: bytes, type, width, height, caption }`;
    if (image.byteLength > MAX_PRODUCT_BYTES) return `${verb}() returned a picture of ${image.byteLength} bytes; the most is ${MAX_PRODUCT_BYTES}`;
    return { image, type, width: v.width as number, height: v.height as number, caption: text(v.caption, 200) ?? 'a picture' };
  }
  if (v.file !== undefined) {
    const f = v.file as Record<string, unknown> | null;
    const bytes = f && typeof f === 'object' ? bytesOf(f.bytes) : null;
    const type = f && typeof f === 'object' ? text(f.type, 100) : null;
    if (!bytes || !type || !MEDIA_TYPE.test(type)) return `${verb}() returns a file as { file: { type, bytes }, caption }`;
    if (bytes.byteLength > MAX_PRODUCT_BYTES) return `${verb}() returned a file of ${bytes.byteLength} bytes; the most is ${MAX_PRODUCT_BYTES}`;
    return { file: { type, bytes }, caption: text(v.caption, 200) ?? 'a file' };
  }
  if (!Array.isArray(v.lines)) return `${verb}() returns { lines: [...] } or { error }`;
  return { lines: v.lines.slice(0, MAX_ITEMS).map((l) => (typeof l === 'string' ? l : String(l)).slice(0, 2000)) };
}

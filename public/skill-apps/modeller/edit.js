// Edits a person makes in the screen, applied to the scene's text. Each changes the values it is
// about and leaves every other character as it was written: comments, spacing, the order of keys,
// one object per line. The agent's next edit then still finds the text it remembers.
//
// Every function takes the text and returns { text } or { error }. Ids are objects' ids; parts are
// not edited here.

import { parse } from './jsonc.js';
import { m } from './geometry.js';

const ID = /^[a-z0-9][a-z0-9-]*$/;

/** A number as the file keeps it: millimetre precision, no float noise. */
export const num = (x) => Number(m(x));

/** A value as JSON, arrays on one line with ", " as the example writes them. */
function json(value) {
  if (Array.isArray(value)) return `[${value.map(json).join(', ')}]`;
  if (typeof value === 'number') return String(num(value));
  return JSON.stringify(value);
}

/** The objects list and each object's node, by id. */
function objectsOf(text) {
  const parsed = parse(text);
  if (!parsed.ok) return { error: `the scene does not load: line ${parsed.error.line}, ${parsed.error.text}` };
  const list = parsed.root.kind === 'object' ? parsed.root.entries.find((e) => e.key === 'objects') : null;
  if (!list || list.value.kind !== 'array') return { error: 'the scene has no "objects" list' };
  const byId = new Map();
  for (const node of list.value.items) {
    if (node.kind !== 'object') continue;
    const id = node.entries.find((e) => e.key === 'id');
    if (id && id.value.kind === 'string') byId.set(id.value.value, node);
  }
  return { list: list.value, byId };
}

const splice = (text, start, end, insert) => text.slice(0, start) + insert + text.slice(end);

/** Sets `fields` of object `id`: an existing key's value is replaced, a new one added at the end; `undefined` removes a key. */
export function setFields(text, id, fields) {
  let out = text;
  for (const [key, value] of Object.entries(fields)) {
    const found = objectsOf(out);
    if (found.error) return found;
    const node = found.byId.get(id);
    if (!node) return { error: `no object \`${id}\`` };
    const i = node.entries.findIndex((e) => e.key === key);
    if (value === undefined) {
      if (i === -1) continue;
      const entry = node.entries[i];
      // With the comma that joins it to its neighbour, so the rest reads as before.
      out = i > 0
        ? splice(out, node.entries[i - 1].value.end, entry.value.end, '')
        : node.entries.length > 1 ? splice(out, entry.start, node.entries[1].start, '') : splice(out, entry.start, entry.value.end, '');
    } else if (i !== -1) {
      const v = node.entries[i].value;
      out = splice(out, v.start, v.end, json(value));
    } else {
      const last = node.entries[node.entries.length - 1];
      out = splice(out, last.value.end, last.value.end, `, ${JSON.stringify(key)}: ${json(value)}`);
    }
  }
  return { text: out };
}

/** The indentation of the line `index` is on. */
function indentAt(text, index) {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart))[0];
}

/** An id not yet used: `chair-2`, `chair-3`, … from `chair` or `chair-2`. */
export function freeId(text, wanted) {
  const found = objectsOf(text);
  if (found.error) return wanted;
  const base = wanted.replace(/-\d+$/, '') || 'object';
  if (!found.byId.has(wanted)) return wanted;
  for (let n = 2; ; n++) if (!found.byId.has(`${base}-${n}`)) return `${base}-${n}`;
}

/** Copies object `id` as `newId` right after it, with `fields` changed (its position, usually). */
export function duplicateObject(text, id, newId, fields) {
  const found = objectsOf(text);
  if (found.error) return found;
  const node = found.byId.get(id);
  if (!node) return { error: `no object \`${id}\`` };
  if (found.byId.has(newId)) return { error: `there is already an object \`${newId}\`` };
  const copy = setFields(`{ "objects": [${text.slice(node.start, node.end)}] }`, id, { ...fields, id: newId });
  if (copy.error) return copy;
  const objectText = copy.text.slice('{ "objects": ['.length, -'] }'.length);
  return { text: splice(text, node.end, node.end, `,\n${indentAt(text, node.start)}${objectText}`) };
}

/** Adds an object written from `fields` after the last one. */
export function addObject(text, fields) {
  const found = objectsOf(text);
  if (found.error) return found;
  if (found.byId.has(fields.id)) return { error: `there is already an object \`${fields.id}\`` };
  const line = `{ ${Object.entries(fields).map(([k, v]) => `${JSON.stringify(k)}: ${json(v)}`).join(', ')} }`;
  const items = found.list.items;
  if (items.length === 0) {
    const inside = found.list.start + 1;
    const indent = `${indentAt(text, found.list.start)}  `;
    return { text: splice(text, inside, found.list.end - 1, `\n${indent}${line}\n${indentAt(text, found.list.start)}`) };
  }
  const last = items[items.length - 1];
  return { text: splice(text, last.end, last.end, `,\n${indentAt(text, last.start)}${line}`) };
}

/** What stands on object `id`, directly: their ids. */
export function standingOn(text, id) {
  const found = objectsOf(text);
  if (found.error) return [];
  const out = [];
  for (const [other, node] of found.byId) {
    const on = node.entries.find((e) => e.key === 'on');
    if (on && on.value.kind === 'string' && on.value.value.split('.')[0] === id) out.push(other);
  }
  return out;
}

/** Removes object `id`. Refused while something stands on it: that would leave it on nothing. */
export function deleteObject(text, id) {
  const found = objectsOf(text);
  if (found.error) return found;
  const node = found.byId.get(id);
  if (!node) return { error: `no object \`${id}\`` };
  const carried = standingOn(text, id);
  if (carried.length) return { error: `${carried.map((c) => `\`${c}\``).join(', ')} ${carried.length === 1 ? 'stands' : 'stand'} on \`${id}\`; move or delete ${carried.length === 1 ? 'it' : 'them'} first` };
  const items = found.list.items;
  const i = items.indexOf(node);
  if (i < items.length - 1) return { text: splice(text, node.start, items[i + 1].start, '') };
  if (i > 0) return { text: splice(text, items[i - 1].end, node.end, '') };
  return { text: splice(text, node.start, node.end, '') };
}

/** Renames object `id`, and every "on" that names it or one of its parts. */
export function renameObject(text, id, newId) {
  if (!ID.test(newId)) return { error: 'an id is lowercase letters, digits and -' };
  const found = objectsOf(text);
  if (found.error) return found;
  if (!found.byId.has(id)) return { error: `no object \`${id}\`` };
  if (newId === id) return { text };
  if (found.byId.has(newId)) return { error: `there is already an object \`${newId}\`` };
  // From the end of the text backwards, so each splice leaves the earlier offsets where they were.
  const edits = [];
  for (const node of found.byId.values()) {
    for (const e of node.entries) {
      if (e.value.kind !== 'string') continue;
      if (e.key === 'id' && e.value.value === id) edits.push([e.value, newId]);
      if (e.key === 'on' && (e.value.value === id || e.value.value.startsWith(`${id}.`))) edits.push([e.value, newId + e.value.value.slice(id.length)]);
    }
  }
  let out = text;
  for (const [v, value] of edits.sort((a, b) => b[0].start - a[0].start)) out = splice(out, v.start, v.end, JSON.stringify(value));
  return { text: out };
}

/**
 * Scales object `id` about its base by `factor`, one number or [x, y, z] along the object's own
 * axes: its sizes, and for an object made of parts every part's sizes and place within it. Where
 * it stands stays where it is. A cylinder stays round and a sphere a sphere, so they take the same
 * factor across (and a sphere all round); a part turned by other than a quarter turn the same in x
 * and z.
 */
export function scaleObject(text, id, factor) {
  const [fx, fy, fz] = Array.isArray(factor) ? factor : [factor, factor, factor];
  if (![fx, fy, fz].every((f) => f > 0 && Number.isFinite(f))) return { error: 'a scale is a number above 0' };
  const found = objectsOf(text);
  if (found.error) return found;
  const node = found.byId.get(id);
  if (!node) return { error: `no object \`${id}\`` };
  const same = (a, b) => Math.abs(a - b) < 1e-9;
  const edits = [];
  const entry = (owner, key) => owner.entries.find((e) => e.key === key);
  const numbers = (e) => (e && e.value.kind === 'array' && e.value.items.every((i) => i.kind === 'number') ? e.value.items.map((i) => i.value) : null);
  /** Scales one shape's sizes; `swap` when it is turned a quarter, so x and z trade places. */
  const scaleShape = (owner, name, swap) => {
    const [sx, sz] = swap ? [fz, fx] : [fx, fz];
    const shape = entry(owner, 'shape')?.value.value;
    const size = entry(owner, 'size');
    const radius = entry(owner, 'radius');
    const height = entry(owner, 'height');
    if (shape === 'box' && numbers(size)) edits.push([size.value, json([numbers(size)[0] * sx, numbers(size)[1] * fy, numbers(size)[2] * sz])]);
    if (shape === 'cylinder') {
      if (!same(sx, sz)) return `\`${name}\` is a cylinder and stays round: scale its x and z by the same amount`;
      if (radius?.value.kind === 'number') edits.push([radius.value, json(radius.value.value * sx)]);
      if (height?.value.kind === 'number') edits.push([height.value, json(height.value.value * fy)]);
    }
    if (shape === 'sphere') {
      if (!same(fx, fy) || !same(fy, fz)) return `\`${name}\` is a sphere: scale it by the same amount all round`;
      if (radius?.value.kind === 'number') edits.push([radius.value, json(radius.value.value * fx)]);
    }
    return null;
  };
  const parts = entry(node, 'parts');
  if (parts && parts.value.kind === 'array') {
    for (const p of parts.value.items) {
      if (p.kind !== 'object') continue;
      const pid = entry(p, 'id')?.value.value ?? 'part';
      const turn = entry(p, 'turn')?.value.kind === 'number' ? entry(p, 'turn').value.value : 0;
      const quarter = Math.round(turn / 90);
      if (!same(turn, quarter * 90) && !same(fx, fz)) return { error: `part \`${pid}\` is turned ${turn}°: scale x and z by the same amount` };
      const problem = scaleShape(p, `${id}.${pid}`, Math.abs(quarter) % 2 === 1);
      if (problem) return { error: problem };
      const at = numbers(entry(p, 'at'));
      if (at) edits.push([entry(p, 'at').value, json(at.length === 3 ? [at[0] * fx, at[1] * fy, at[2] * fz] : [at[0] * fx, at[1] * fz])]);
    }
  } else {
    const problem = scaleShape(node, id, false);
    if (problem) return { error: problem };
  }
  let out = text;
  // From the end backwards, so each splice leaves the earlier offsets where they were.
  for (const [v, value] of edits.sort((a, b) => b[0].start - a[0].start)) out = splice(out, v.start, v.end, value);
  return { text: out };
}

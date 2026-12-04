// The scene document, `scene/1`: reading it, and placing everything in it.
//
// load(text) reads a document and returns { scene, errors }. An error is { line, text, valid? }
// and means the document cannot be used at all: syntax, an unknown key, a name that names nothing.
// resolve(scene) places every object and part and returns the solids they are made of.

import { parse } from './jsonc.js';
import { rectFootprint, circleFootprint, topAt, distanceOutside } from './geometry.js';

export const FORMAT = 'scene/1';

const ID = /^[a-z0-9][a-z0-9-]*$/;
const COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

/** The size keys each shape takes. */
export const SHAPES = {
  box: ['size'],
  cylinder: ['radius', 'height'],
  sphere: ['radius'],
};
const SIZE_KEYS = ['size', 'radius', 'height'];
const TOP_KEYS = ['format', 'materials', 'objects'];
const OBJECT_KEYS = ['id', 'shape', ...SIZE_KEYS, 'parts', 'at', 'turn', 'tilt', 'on', 'material', 'mounted'];
const PART_KEYS = ['id', 'shape', ...SIZE_KEYS, 'at', 'turn', 'on', 'material'];
const MATERIAL_KEYS = ['color', 'roughness', 'metalness'];

const list = (names) => names.map((n) => `\`${n}\``).join(', ');
const keyOf = (node, key) => node.entries.find((e) => e.key === key);

export function load(text) {
  const parsed = parse(text);
  if (!parsed.ok) return { scene: null, errors: [parsed.error] };
  const errors = [];
  const err = (line, text, valid) => errors.push(valid ? { line, text, valid } : { line, text });
  const root = parsed.root;
  if (root.kind !== 'object') {
    err(root.line, 'a scene is an object: { "format": "scene/1", "objects": [ ... ] }');
    return { scene: null, errors };
  }

  for (const e of root.entries) {
    if (!TOP_KEYS.includes(e.key)) err(e.line, `unknown key "${e.key}"; a scene has ${list(TOP_KEYS)}`, TOP_KEYS);
  }

  const format = keyOf(root, 'format');
  if (!format) {
    err(root.line, `the first field names the format: "format": "${FORMAT}"`);
  } else if (format.value.kind !== 'string') {
    err(format.line, `"format" is a string: "${FORMAT}"`);
  } else if (format.value.value !== FORMAT) {
    const v = format.value.value;
    const newer = /^scene\/(\d+)$/.exec(v);
    err(format.line, newer && Number(newer[1]) > 1
      ? `made with a newer modeller (${v}); this one reads ${FORMAT}`
      : `"format" is "${FORMAT}", not "${v}"`);
  }

  const materials = new Map();
  const matNode = keyOf(root, 'materials');
  if (matNode) {
    if (matNode.value.kind !== 'object') {
      err(matNode.line, '"materials" is an object of named materials: { "oak": { "color": "#9a6b3f" } }');
    } else {
      for (const m of matNode.value.entries) {
        if (!ID.test(m.key)) err(m.line, `material name "${m.key}": use lowercase letters, digits and -`);
        if (m.value.kind !== 'object') {
          err(m.line, `material "${m.key}" is an object: { "color": "#9a6b3f" }`);
          continue;
        }
        const mat = { name: m.key, line: m.line, color: '#b8b8b8', roughness: 0.7, metalness: 0 };
        for (const f of m.value.entries) {
          if (!MATERIAL_KEYS.includes(f.key)) {
            err(f.line, `unknown key "${f.key}" in material "${m.key}"; a material has ${list(MATERIAL_KEYS)}`, MATERIAL_KEYS);
          } else if (f.key === 'color') {
            if (f.value.kind !== 'string' || !COLOR.test(f.value.value)) err(f.line, '"color" is a hex colour: "#9a6b3f"');
            else mat.color = f.value.value;
          } else if (f.value.kind !== 'number' || f.value.value < 0 || f.value.value > 1) {
            err(f.line, `"${f.key}" is a number from 0 to 1`);
          } else {
            mat[f.key] = f.value.value;
          }
        }
        materials.set(m.key, mat);
      }
    }
  }

  const objects = [];
  const objNode = keyOf(root, 'objects');
  if (!objNode) {
    err(root.line, 'a scene lists its objects: "objects": [ ... ]');
  } else if (objNode.value.kind !== 'array') {
    err(objNode.line, '"objects" is a list: "objects": [ { "id": "table", ... } ]');
  } else {
    const ids = new Map();
    for (const node of objNode.value.items) {
      const obj = readThing(node, OBJECT_KEYS, 'object', err, materials);
      if (!obj) continue;
      if (ids.has(obj.id)) err(obj.line, `two objects are called \`${obj.id}\` (lines ${ids.get(obj.id)} and ${obj.line})`);
      else ids.set(obj.id, obj.line);
      objects.push(obj);
    }
  }

  const scene = { materials, objects };
  checkReferences(scene, err);
  errors.sort((a, b) => a.line - b.line);
  return { scene: errors.length ? null : scene, errors };
}

/** One object or part, checked against the keys it may have. */
function readThing(node, allowed, what, err, materials) {
  if (node.kind !== 'object') {
    err(node.line, `each ${what} is an object: { "id": "mug", "shape": "cylinder", ... }`);
    return null;
  }
  const t = { line: node.line, id: null, shape: null, at: null, atLine: node.line, turn: 0, tilt: [0, 0], on: null, onLine: node.line, material: null, mounted: false, parts: null };
  const idEntry = keyOf(node, 'id');
  const name = idEntry && idEntry.value.kind === 'string' ? idEntry.value.value : null;
  const label = name ? `\`${name}\`` : `the ${what} on line ${node.line}`;

  for (const e of node.entries) {
    if (!allowed.includes(e.key)) {
      const hint = what === 'part' && e.key === 'parts' ? '; parts cannot have parts of their own' : '';
      err(e.line, `unknown key "${e.key}" in ${label}${hint}; ${what === 'part' ? 'a part' : 'an object'} has ${list(allowed)}`, allowed);
    }
  }

  if (!idEntry) err(node.line, `every ${what} needs an "id": "${what === 'part' ? 'leg-1' : 'table'}"`);
  else if (!name || !ID.test(name)) {
    const like = name ? name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') : '';
    err(idEntry.line, `"id" uses lowercase letters, digits and -${like ? `: "${like}"` : ''}`);
  }
  else t.id = name;

  const shapeEntry = keyOf(node, 'shape');
  const partsEntry = keyOf(node, 'parts');
  if (shapeEntry && partsEntry) {
    err(shapeEntry.line, `${label} has both "shape" and "parts"; an object is one shape, or is made of parts`);
  } else if (!shapeEntry && !partsEntry) {
    err(node.line, what === 'part'
      ? `part ${label} needs a "shape": ${list(Object.keys(SHAPES))}`
      : `${label} needs a "shape" (${list(Object.keys(SHAPES))}) or "parts"`);
  }

  if (shapeEntry) {
    const shape = shapeEntry.value.kind === 'string' ? shapeEntry.value.value : null;
    if (!shape || !(shape in SHAPES)) {
      err(shapeEntry.line, `no shape \`${shape ?? '?'}\`; shapes: ${list(Object.keys(SHAPES))}`, Object.keys(SHAPES));
    } else {
      t.shape = shape;
      readSize(node, t, shape, label, err);
    }
  } else {
    for (const k of SIZE_KEYS) {
      const e = keyOf(node, k);
      if (e) err(e.line, `"${k}" belongs on a shape; ${label} is made of parts, so give each part its size`);
    }
  }

  if (partsEntry && allowed.includes('parts')) {
    if (partsEntry.value.kind !== 'array' || partsEntry.value.items.length === 0) {
      err(partsEntry.line, '"parts" is a list of at least one part: [ { "id": "top", "shape": "box", ... } ]');
    } else {
      t.parts = [];
      const ids = new Map();
      for (const pn of partsEntry.value.items) {
        const part = readThing(pn, PART_KEYS, 'part', err, materials);
        if (!part) continue;
        if (ids.has(part.id)) err(part.line, `two parts of ${label} are called \`${part.id}\` (lines ${ids.get(part.id)} and ${part.line})`);
        else ids.set(part.id, part.line);
        t.parts.push(part);
      }
    }
  }

  const onEntry = keyOf(node, 'on');
  if (onEntry) {
    if (onEntry.value.kind !== 'string' || !onEntry.value.value) err(onEntry.line, `"on" names what ${label} stands on: "on": "table"`);
    else { t.on = onEntry.value.value; t.onLine = onEntry.line; }
  }

  const atEntry = keyOf(node, 'at');
  const want = t.on ? 2 : 3;
  if (atEntry) {
    t.atLine = atEntry.line;
    const v = atEntry.value;
    const nums = v.kind === 'array' && v.items.every((i) => i.kind === 'number') ? v.items.map((i) => i.value) : null;
    if (!nums) {
      err(atEntry.line, want === 3 ? '"at" is [x, y, z] in metres' : '"at" is [x, z] in metres');
    } else if (want === 2 && nums.length === 3 && nums[1] === 0) {
      // [x, 0, z] on something says the same as [x, z]: no height of its own. It is the commonest
      // way the position is written, and refusing it costs a rewrite of the whole file.
      t.at = [nums[0], nums[2]];
    } else if (nums.length !== want) {
      err(atEntry.line, want === 2
        ? `with "on", "at" is [x, z]: the height comes from \`${t.on}\`. For a height of its own, leave "on" out`
        : '"at" is [x, y, z]; [x, z] is for something with "on"');
    } else {
      t.at = nums;
    }
  }
  if (!t.at) t.at = want === 3 ? [0, 0, 0] : [0, 0];

  const turnEntry = keyOf(node, 'turn');
  if (turnEntry) {
    if (turnEntry.value.kind !== 'number') err(turnEntry.line, '"turn" is degrees about the vertical axis: "turn": 90');
    else t.turn = turnEntry.value.value;
  }

  const tiltEntry = keyOf(node, 'tilt');
  if (tiltEntry && allowed.includes('tilt')) {
    const v = tiltEntry.value;
    const nums = v.kind === 'array' && v.items.length === 2 && v.items.every((i) => i.kind === 'number') ? v.items.map((i) => i.value) : null;
    if (!nums) err(tiltEntry.line, '"tilt" is degrees about the x and z axes, before "turn": "tilt": [0, 15]');
    else t.tilt = nums;
  }

  const matEntry = keyOf(node, 'material');
  if (matEntry) {
    const name = matEntry.value.kind === 'string' ? matEntry.value.value : null;
    if (!name || !materials.has(name)) {
      const names = [...materials.keys()];
      err(matEntry.line, names.length
        ? `no material \`${name ?? '?'}\`; materials: ${list(names)}`
        : `no material \`${name ?? '?'}\`; this scene defines none: add it under "materials"`, names);
    } else {
      t.material = name;
    }
  }

  const mountedEntry = keyOf(node, 'mounted');
  if (mountedEntry) {
    if (mountedEntry.value.kind !== 'boolean') err(mountedEntry.line, '"mounted" is true or false');
    else t.mounted = mountedEntry.value.value;
  }

  return t.id ? t : null;
}

function readSize(node, t, shape, label, err) {
  const wanted = SHAPES[shape];
  for (const k of SIZE_KEYS) {
    const e = keyOf(node, k);
    if (!e) continue;
    if (!wanted.includes(k)) {
      err(e.line, `a ${shape} takes ${list(wanted)}, not "${k}"`, wanted);
      continue;
    }
    if (k === 'size') {
      const v = e.value;
      const nums = v.kind === 'array' && v.items.every((i) => i.kind === 'number') ? v.items.map((i) => i.value) : null;
      if (!nums || nums.length !== 3 || nums.some((n) => n <= 0)) err(e.line, '"size" is [width, height, depth] in metres, each more than 0');
      else t.size = nums;
    } else if (e.value.kind !== 'number' || e.value.value <= 0) {
      err(e.line, `"${k}" is a length in metres, more than 0`);
    } else {
      t[k] = e.value.value;
    }
  }
  for (const k of wanted) {
    if (!keyOf(node, k)) {
      const example = k === 'size' ? '"size": [0.4, 0.4, 0.4]' : `"${k}": 0.1`;
      err(node.line, `${shape} ${label} needs ${example}`);
    }
  }
}

/** "on" names that exist, and nothing standing on itself through a chain. */
function checkReferences(scene, err) {
  const byId = new Map(scene.objects.map((o) => [o.id, o]));
  for (const o of scene.objects) {
    if (o.on) {
      const [target, part, extra] = o.on.split('.');
      const t = byId.get(target);
      if (extra !== undefined || !t) {
        const others = scene.objects.filter((x) => x !== o).map((x) => x.id);
        err(o.onLine, `"on": no object \`${o.on}\`; objects: ${list(others)}`, others);
      } else if (target === o.id) {
        err(o.onLine, `\`${o.id}\` cannot stand on itself`);
      } else if (part !== undefined && !(t.parts ?? []).some((p) => p.id === part)) {
        const names = (t.parts ?? []).map((p) => `${t.id}.${p.id}`);
        err(o.onLine, names.length
          ? `"on": \`${t.id}\` has no part \`${part}\`; its parts: ${list(names)}`
          : `"on": \`${t.id}\` has no parts; use "on": "${t.id}"`, names);
      }
    }
    for (const p of o.parts ?? []) {
      if (!p.on) continue;
      const sibs = o.parts.filter((x) => x !== p).map((x) => x.id);
      if (p.on === p.id) err(p.onLine, `part \`${p.id}\` cannot stand on itself`);
      else if (!sibs.includes(p.on)) err(p.onLine, `"on": \`${o.id}\` has no part \`${p.on}\`; a part stands on another part of the same object: ${list(sibs)}`, sibs);
    }
    const cycle = findCycle(o.parts ?? [], (p) => p.on);
    if (cycle) err(cycle[0].onLine, `parts of \`${o.id}\` stand on each other in a circle: ${cycle.map((p) => p.id).join(' → ')} → ${cycle[0].id}`);
  }
  const cycle = findCycle(scene.objects, (o) => o.on && o.on.split('.')[0]);
  if (cycle) err(cycle[0].onLine, `objects stand on each other in a circle: ${cycle.map((o) => o.id).join(' → ')} → ${cycle[0].id}`);
}

function findCycle(things, next) {
  const byId = new Map(things.map((t) => [t.id, t]));
  const state = new Map();
  for (const start of things) {
    const path = [];
    let t = start;
    while (t && !state.has(t.id)) {
      state.set(t.id, 'open');
      path.push(t);
      t = byId.get(next(t));
    }
    if (t && state.get(t.id) === 'open') return path.slice(path.indexOf(t));
    for (const p of path) state.set(p.id, 'done');
  }
  return null;
}

/** Things in an order where whatever one stands on comes before it. */
function order(things, next) {
  const byId = new Map(things.map((t) => [t.id, t]));
  const out = [];
  const done = new Set();
  const visit = (t) => {
    if (!t || done.has(t.id)) return;
    done.add(t.id);
    visit(byId.get(next(t)));
    out.push(t);
  };
  things.forEach(visit);
  return out;
}

/** A ground-plane offset turned by `deg` about the vertical axis, as "turn" turns things. */
export function turnVec(x, z, deg) {
  const a = (deg * Math.PI) / 180;
  return [x * Math.cos(a) + z * Math.sin(a), -x * Math.sin(a) + z * Math.cos(a)];
}

function solidOf(shape, t, base, turn, objectId, partId, material) {
  const dims = shape === 'box' ? { size: t.size } : shape === 'cylinder' ? { radius: t.radius, height: t.height } : { radius: t.radius };
  const common = { object: objectId, part: partId, shape, material, base, turn, dims };
  if (shape === 'box') {
    return { ...common, kind: 'prism', footprint: rectFootprint(base[0], base[2], t.size[0], t.size[2], turn), y0: base[1], y1: base[1] + t.size[1] };
  }
  if (shape === 'cylinder') {
    return { ...common, kind: 'prism', footprint: circleFootprint(base[0], base[2], t.radius), y0: base[1], y1: base[1] + t.height };
  }
  return { ...common, kind: 'ball', c: [base[0], base[1] + t.radius, base[2]], r: t.radius };
}

/** Where a point lands on top of some solids: the highest top over it, or the edge it missed. */
function landOn(solids, p) {
  let top = null;
  for (const s of solids) {
    const y = topAt(s, p);
    if (y !== null && (top === null || y > top)) top = y;
  }
  if (top !== null) return { y: top, offEdge: null };
  const by = Math.min(...solids.map((s) => distanceOutside(s, p)));
  return { y: Math.max(...solids.map((s) => (s.kind === 'ball' ? s.c[1] + s.r : s.y1))), offEdge: by };
}

/**
 * Every object placed. Returns { placed: Map id → Placed, solids } where Placed is
 * { object, origin: [x, y, z], turn, solids, parts: Map partId → { origin, turn, solids, offEdge } , offEdge }.
 * offEdge is how far the base centre of something with "on" misses what it stands on, or null.
 */
export function resolve(scene) {
  const placed = new Map();
  const all = [];
  for (const o of order(scene.objects, (x) => x.on && x.on.split('.')[0])) {
    let origin;
    let turn = o.turn;
    let offEdge = null;
    if (o.on) {
      const [targetId, partId] = o.on.split('.');
      const target = placed.get(targetId);
      const solids = partId ? target.parts.get(partId).solids : target.solids;
      const [dx, dz] = turnVec(o.at[0], o.at[1], target.turn);
      const p = [target.origin[0] + dx, target.origin[2] + dz];
      const land = landOn(solids, p);
      origin = [p[0], land.y, p[1]];
      turn = target.turn + o.turn;
      offEdge = land.offEdge;
    } else {
      origin = o.at.slice();
    }

    const entry = { object: o, origin, turn, solids: [], parts: new Map(), offEdge };
    if (o.shape) {
      const s = solidOf(o.shape, o, origin, turn, o.id, null, o.material);
      entry.solids.push(s);
    } else {
      for (const part of order(o.parts, (x) => x.on)) {
        let base;
        let partOffEdge = null;
        const partTurn = turn + part.turn;
        if (part.on) {
          const sib = entry.parts.get(part.on);
          const [dx, dz] = turnVec(part.at[0], part.at[1], turn);
          const p = [origin[0] + dx, origin[2] + dz];
          const land = landOn(sib.solids, p);
          base = [p[0], land.y, p[1]];
          partOffEdge = land.offEdge;
        } else {
          const [dx, dz] = turnVec(part.at[0], part.at[2], turn);
          base = [origin[0] + dx, origin[1] + part.at[1], origin[2] + dz];
        }
        const s = solidOf(part.shape, part, base, partTurn, o.id, part.id, part.material ?? o.material);
        entry.parts.set(part.id, { part, origin: base, turn: partTurn, solids: [s], offEdge: partOffEdge });
        entry.solids.push(s);
      }
    }
    if (o.tilt && (o.tilt[0] || o.tilt[1])) tiltSolids(entry.solids, origin, turn, o.tilt);
    placed.set(o.id, entry);
    all.push(...entry.solids);
  }
  return { placed, solids: all };
}

/* ---------- Tilt ---------- */

const rad = (d) => (d * Math.PI) / 180;
/** 3×3 rotation matrices, rows first, as three.js turns things (y up). */
const rotY = (a) => [[Math.cos(a), 0, Math.sin(a)], [0, 1, 0], [-Math.sin(a), 0, Math.cos(a)]];
const rotX = (a) => [[1, 0, 0], [0, Math.cos(a), -Math.sin(a)], [0, Math.sin(a), Math.cos(a)]];
const rotZ = (a) => [[Math.cos(a), -Math.sin(a), 0], [Math.sin(a), Math.cos(a), 0], [0, 0, 1]];
const mul = (a, b) => a.map((row) => [0, 1, 2].map((j) => row[0] * b[0][j] + row[1] * b[1][j] + row[2] * b[2][j]));
const apply = (m, v) => m.map((row) => row[0] * v[0] + row[1] * v[1] + row[2] * v[2]);

/** A rotation matrix as a quaternion [x, y, z, w]. */
function quaternion(m) {
  const tr = m[0][0] + m[1][1] + m[2][2];
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2;
    return [(m[2][1] - m[1][2]) / s, (m[0][2] - m[2][0]) / s, (m[1][0] - m[0][1]) / s, s / 4];
  }
  if (m[0][0] > m[1][1] && m[0][0] > m[2][2]) {
    const s = Math.sqrt(1 + m[0][0] - m[1][1] - m[2][2]) * 2;
    return [s / 4, (m[0][1] + m[1][0]) / s, (m[0][2] + m[2][0]) / s, (m[2][1] - m[1][2]) / s];
  }
  if (m[1][1] > m[2][2]) {
    const s = Math.sqrt(1 + m[1][1] - m[0][0] - m[2][2]) * 2;
    return [(m[0][1] + m[1][0]) / s, s / 4, (m[1][2] + m[2][1]) / s, (m[0][2] - m[2][0]) / s];
  }
  const s = Math.sqrt(1 + m[2][2] - m[0][0] - m[1][1]) * 2;
  return [(m[0][2] + m[2][0]) / s, (m[1][2] + m[2][1]) / s, s / 4, (m[1][0] - m[0][1]) / s];
}

/** The convex hull of points in the ground plane, ordered as rectFootprint orders a rectangle's corners. */
function hull(points) {
  const p = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const q of p) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 1e-12) lower.pop(); lower.push(q); }
  const upper = [];
  for (const q of p.reverse()) { while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 1e-12) upper.pop(); upper.push(q); }
  return lower.slice(0, -1).concat(upper.slice(0, -1)).reverse();
}

/** Points on a solid's surface that its outline and height range come from, as it stands untilted. */
function samplePoints(s) {
  const [bx, by, bz] = s.base;
  const turn = rotY(rad(s.turn));
  const at = (x, y, z) => { const r = apply(turn, [x, y, z]); return [bx + r[0], by + r[1], bz + r[2]]; };
  if (s.shape === 'box') {
    const [w, h, d] = s.dims.size;
    const out = [];
    for (const x of [-w / 2, w / 2]) for (const y of [0, h]) for (const z of [-d / 2, d / 2]) out.push(at(x, y, z));
    return out;
  }
  const out = [];
  for (let i = 0; i < 24; i++) {
    const a = (i / 24) * Math.PI * 2;
    const x = Math.cos(a) * s.dims.radius;
    const z = Math.sin(a) * s.dims.radius;
    out.push(at(x, 0, z), at(x, s.dims.height, z));
  }
  return out;
}

/**
 * Tilts an object's solids about its base centre: "tilt" [x, z] degrees, then its turn. A tilted
 * solid is checked as the space it takes up: the outline of its points seen from above, from its
 * lowest point to its highest. `pose` keeps its true position and rotation for drawing.
 */
function tiltSolids(solids, origin, turn, tilt) {
  const yaw = rotY(rad(turn));
  const unyaw = rotY(rad(-turn));
  const tiltM = mul(mul(mul(yaw, rotX(rad(tilt[0]))), rotZ(rad(tilt[1]))), unyaw);
  const move = (p) => { const r = apply(tiltM, [p[0] - origin[0], p[1] - origin[1], p[2] - origin[2]]); return [origin[0] + r[0], origin[1] + r[1], origin[2] + r[2]]; };
  for (const s of solids) {
    if (s.kind === 'ball') {
      s.c = move(s.c);
      s.pose = { center: s.c, quaternion: [0, 0, 0, 1] };
      continue;
    }
    const height = s.shape === 'box' ? s.dims.size[1] : s.dims.height;
    const center = move([s.base[0], s.base[1] + height / 2, s.base[2]]);
    const points = samplePoints(s).map(move);
    s.pose = { center, quaternion: quaternion(mul(tiltM, rotY(rad(s.turn)))) };
    s.footprint = { type: 'poly', points: hull(points.map((p) => [p[0], p[2]])) };
    s.y0 = Math.min(...points.map((p) => p[1]));
    s.y1 = Math.max(...points.map((p) => p[1]));
  }
}

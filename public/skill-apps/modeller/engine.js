// The modeller's engine: 3D scenes as data (`*.scene.json`, format scene/1).
//
// validate  whether a document can be used at all; only the file itself decides
// check     what is wrong in a scene that loads: floating, sunk, overlapping, off the edge,
//           parts that do not touch
// show      the scene in outline, or one object in detail
// render    a picture of the scene or of one object (render.js, with three.js)
// export    the scene or one object as .glb or .stl

import { load, resolve, turnVec } from './scene.js';
import { TOLERANCE, gap, heightRange, baseOver, extent, m } from './geometry.js';

export function validate(doc) {
  return load(doc.text).errors;
}

const name = (id) => `\`${id}\``;
const solidName = (s) => (s.part ? `${s.object}.${s.part}` : s.object);
const vec = (v) => `[${v.map(m).join(', ')}]`;

/** The fields that stand an object, placed at `e`, on object `t` where it already is. */
function onFix(e, t) {
  const [x, z] = turnVec(e.origin[0] - t.origin[0], e.origin[2] - t.origin[2], -t.turn);
  const turn = e.turn - t.turn;
  return `"on": "${t.object.id}", "at": ${vec([x, z])}${Math.abs(turn) > 1e-9 ? `, "turn": ${m(turn)}` : ''}`;
}

export async function check(doc) {
  const { scene } = load(doc.text);
  if (!scene) return { findings: [], summary: 'nothing: the scene does not load' };
  const { placed, solids } = resolve(scene);
  const findings = [];
  const problem = (id, code, text, hint) => findings.push({ id, level: 'problem', code, text, ...(hint ? { hint } : {}) });

  const indexOf = new Map(scene.objects.map((o, i) => [o.id, i]));
  let partCount = 0;

  for (const o of scene.objects) {
    const e = placed.get(o.id);
    partCount += o.parts ? o.parts.length : 0;

    if (o.on && e.offEdge > TOLERANCE) {
      problem(o.id, 'off-edge', `stands on ${name(o.on)}, but its centre is ${m(e.offEdge)} m past the edge`, `Change "at" so its centre is over ${name(o.on)}.`);
    }
    for (const [pid, p] of e.parts) {
      if (p.part.on && p.offEdge > TOLERANCE) {
        problem(`${o.id}.${pid}`, 'off-edge', `stands on ${name(`${o.id}.${p.part.on}`)}, but its centre is ${m(p.offEdge)} m past the edge`, `Change its "at" so its centre is over ${name(p.part.on)}.`);
      }
    }

    if (o.on || o.mounted) continue;
    const bottom = Math.min(...e.solids.map((s) => heightRange(s)[0]));
    if (bottom < -TOLERANCE) {
      const at = [o.at[0], o.at[1] - bottom, o.at[2]];
      problem(o.id, 'below-ground', `goes ${m(-bottom)} m below the ground`, `Raise it: "at": ${vec(at)}.`);
      continue;
    }
    const base = e.solids.filter((s) => heightRange(s)[0] <= bottom + TOLERANCE);
    let support = { top: 0, by: null };
    // A base inside something is held by it: that is an overlap, reported below, not floating.
    let inside = false;
    for (const s of solids) {
      if (s.object === o.id || !base.some((b) => baseOver(b, s))) continue;
      const [y0, top] = heightRange(s);
      if (top > bottom + TOLERANCE) {
        if (y0 < bottom) inside = true;
        continue;
      }
      if (top > support.top) support = { top, by: s };
    }
    const lift = bottom - support.top;
    if (lift > TOLERANCE && !inside) {
      if (support.by) {
        const t = placed.get(support.by.object);
        problem(o.id, 'floating', `floats ${m(lift)} m above ${name(t.object.id)}`, `Replace its "at" with ${onFix(e, t)}.`);
      } else {
        const at = [o.at[0], o.at[1] - lift, o.at[2]];
        problem(o.id, 'floating', `floats ${m(lift)} m above the ground`, `Put it down: "at": ${vec(at)}, or "on" what it stands on. If something the scene does not show holds it, add "mounted": true.`);
      }
    }
  }

  // Overlaps between objects: one finding per pair, at its deepest.
  const pairs = new Map();
  for (let i = 0; i < solids.length; i++) {
    for (let j = i + 1; j < solids.length; j++) {
      const a = solids[i];
      const b = solids[j];
      if (a.object === b.object) continue;
      const g = gap(a, b);
      if (g >= -TOLERANCE) continue;
      // Named after the later of the two in the file: usually the one just added or moved.
      const [later, earlier] = indexOf.get(a.object) > indexOf.get(b.object) ? [a, b] : [b, a];
      const key = `${later.object}|${earlier.object}`;
      const prev = pairs.get(key);
      if (!prev || g < prev.g) pairs.set(key, { g, later, earlier });
    }
  }
  for (const { g, later, earlier } of [...pairs.values()].sort((x, y) => indexOf.get(x.later.object) - indexOf.get(y.later.object))) {
    const depth = -g;
    const [lowL] = heightRange(later);
    const [, topE] = heightRange(earlier);
    const sunk = lowL < topE && topE - lowL <= depth + TOLERANCE && heightRange(earlier)[0] < lowL;
    const subject = solidName(later);
    const text = `${later.part ? `${name(subject)} ` : ''}goes ${m(depth)} m into ${name(solidName(earlier))}`;
    const mover = placed.get(later.object);
    const hint = sunk && !later.part && !mover.object.on
      ? `Replace its "at" with ${onFix(mover, placed.get(earlier.object))}.`
      : `Move one of them at least ${m(depth)} m.`;
    problem(later.object, sunk ? 'sunk' : 'overlap', text, hint);
  }

  // Parts of one object that do not touch the rest of it.
  for (const o of scene.objects) {
    if (!o.parts || o.parts.length < 2) continue;
    const parts = [...placed.get(o.id).parts.values()].map((p) => p.solids[0]);
    const main = new Set([parts[0]]);
    const queue = [parts[0]];
    while (queue.length) {
      const s = queue.shift();
      for (const t of parts) {
        if (main.has(t) || gap(s, t) > TOLERANCE) continue;
        main.add(t);
        queue.push(t);
      }
    }
    for (const s of parts) {
      if (main.has(s)) continue;
      const away = Math.min(...[...main].map((t) => gap(s, t)));
      problem(o.id, 'not-joined', `part ${s.part} does not touch the rest of ${name(o.id)} (${m(away)} m away)`, 'Move it until it touches, or stand it "on" another part.');
    }
  }

  const used = new Set();
  for (const s of solids) if (s.material) used.add(s.material);
  for (const mat of scene.materials.keys()) {
    if (!used.has(mat)) findings.push({ id: mat, level: 'note', code: 'unused-material', text: `material ${name(mat)} is not used` });
  }

  const n = scene.objects.length;
  const summary = `${n} object${n === 1 ? '' : 's'}${partCount ? `, ${partCount} parts` : ''}`;
  return { findings, summary };
}

function size(solids) {
  return extent(solids).map(m).join(' × ');
}

/**
 * The size of what an export wrote, in the file's own units and axes, so nobody has to open the
 * file to learn it: glTF keeps metres with y up, STL is millimetres with z up.
 */
export function exportedSize(solids, type) {
  const [w, h, d] = extent(solids);
  if (type === 'model/stl') return `${[w, d, h].map((v) => String(Math.round(v * 1000))).join(' × ')} mm (x × y × z, z up)`;
  return `${[w, h, d].map(m).join(' × ')} m (x × y × z, y up)`;
}

function shapeText(t) {
  if (t.shape === 'box') return `box ${t.size.map(m).join(' × ')}`;
  if (t.shape === 'cylinder') return `cylinder r ${m(t.radius)} h ${m(t.height)}`;
  if (t.shape === 'sphere') return `sphere r ${m(t.radius)}`;
  return '';
}

function placeText(t, origin, turn) {
  const at = t.on ? `on ${t.on} at ${vec(t.at)} → ${vec(origin)}` : `at ${vec(origin)}`;
  const turned = turn ? `${at} turn ${m(turn)}` : at;
  return t.tilt && (t.tilt[0] || t.tilt[1]) ? `${turned} tilt ${vec(t.tilt)}` : turned;
}

function objectLine(o, e) {
  const what = o.shape ? shapeText(o) : `${o.parts.length} parts, ${size(e.solids)} m`;
  return [o.id, what, placeText(o, e.origin, e.turn), o.material ?? ''].filter(Boolean).join('   ');
}

export const verbs = {
  async show(request) {
    const { scene } = load(request.doc.text);
    if (!scene) return { error: 'the scene does not load' };
    const { placed } = resolve(scene);
    const target = request.target;
    if (!target) {
      const lines = scene.objects.map((o) => objectLine(o, placed.get(o.id)));
      const mats = [...scene.materials.values()].map((x) => `${x.name} ${x.color}`);
      if (mats.length) lines.push('', `materials: ${mats.join(', ')}`);
      return { lines };
    }
    const [id, partId] = target.split('.');
    const e = placed.get(id);
    if (!e) return { error: `no object ${name(target)}; objects: ${scene.objects.map((o) => name(o.id)).join(', ')}` };
    const o = e.object;
    if (partId && !e.parts.has(partId)) {
      return { error: `${name(id)} has no part ${name(partId)}${o.parts ? `; its parts: ${o.parts.map((p) => name(p.id)).join(', ')}` : ''}` };
    }
    const lines = [objectLine(o, e)];
    const [lo, hi] = [Math.min(...e.solids.map((s) => heightRange(s)[0])), Math.max(...e.solids.map((s) => heightRange(s)[1]))];
    lines.push(`size ${size(e.solids)} m, from height ${m(lo)} to ${m(hi)}`);
    const carried = scene.objects.filter((x) => x.on && x.on.split('.')[0] === id).map((x) => x.id);
    if (carried.length) lines.push(`on it: ${carried.join(', ')}`);
    if (o.mounted) lines.push('mounted: held by something the scene does not show');
    for (const [pid, p] of e.parts) {
      if (partId && pid !== partId) continue;
      const s = p.solids[0];
      const [y0, y1] = heightRange(s);
      lines.push(`  ${pid}   ${shapeText(p.part)}   ${placeText(p.part, p.origin, p.turn)}   height ${m(y0)} to ${m(y1)}${p.part.material ? `   ${p.part.material}` : ''}`);
    }
    return { lines };
  },

  async render(request) {
    const loaded = drawable(request);
    if (loaded.error) return loaded;
    const view = request.options.view ?? 'front-right';
    const { picture, VIEW_NAMES } = await import('./render.js');
    if (!VIEW_NAMES.includes(view)) return { error: `no view \`${view}\`; views: ${VIEW_NAMES.map(name).join(', ')}` };
    const width = pixels(request.options.width, 1024);
    const height = pixels(request.options.height, 768);
    if (typeof width === 'string') return { error: `--width ${width}` };
    if (typeof height === 'string') return { error: `--height ${height}` };
    const type = request.type ?? 'image/png';
    if (type !== 'image/png' && type !== 'image/jpeg') return { error: 'render makes PNG or JPEG pictures: give the file a .png or .jpg name' };
    const image = await picture(loaded.solids, loaded.scene.materials, { focus: request.target, view, width, height, type });
    const what = request.target ? name(request.target) : 'the scene';
    return { image, type, width, height, caption: `${what} from the ${view.replace('-', ' ')}` };
  },

  async export(request) {
    const loaded = drawable(request);
    if (loaded.error) return loaded;
    const type = request.type;
    if (type !== 'model/gltf-binary' && type !== 'model/stl') {
      return { error: 'export writes .glb (glTF: metres, y up, with materials) or .stl (for printing: millimetres, z up, no materials)' };
    }
    const { file } = await import('./render.js');
    const bytes = await file(loaded.solids, loaded.scene.materials, { focus: request.target, type });
    const what = request.target ? name(request.target) : 'the scene';
    const made = loaded.solids.filter((x) => !request.target || inFocus(x, request.target));
    return { file: { type, bytes }, caption: `${what}, ${made.length} ${made.length === 1 ? 'mesh' : 'meshes'}, ${exportedSize(made, type)}` };
  },
};

const inFocus = (s, target) => (target.includes('.') ? solidName(s) === target : s.object === target);

/** The scene's solids, and whether the target names one of its objects or parts. */
function drawable(request) {
  const { scene } = load(request.doc.text);
  if (!scene) return { error: 'the scene does not load' };
  const { placed, solids } = resolve(scene);
  const target = request.target;
  if (target) {
    const [id, partId] = target.split('.');
    const e = placed.get(id);
    if (!e) return { error: `no object ${name(target)}; objects: ${scene.objects.map((o) => name(o.id)).join(', ')}` };
    if (partId && !e.parts.has(partId)) return { error: `${name(id)} has no part ${name(partId)}` };
  }
  return { scene, solids };
}

/** A size in pixels from an option, or what is wrong with it. */
function pixels(value, fallback) {
  if (value === undefined) return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n >= 16 && n <= 4096 ? n : `is a whole number of pixels from 16 to 4096, not ${value === true ? 'nothing' : value}`;
}

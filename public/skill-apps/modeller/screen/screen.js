// The modeller's screen: the scene to turn around, with its objects beside it. What `modeller
// check` finds is for the agent, which gets it when it writes; the person is not shown it here.
//
// It reads the document through `ctx`, as the engine does, and draws it with the meshes, ground and
// lights `modeller render` uses. When the file changes it reads it again and leaves the view where
// the person put it. A file that stops loading leaves the last scene that did on screen, with what
// is wrong listed beside it. Selecting an object here is what `modeller selection` reports.
//
// With Edit on, the person changes the scene here: the panel's fields, Add, Duplicate, Delete, and
// dragging an object (dropped on another, it stands on that one). Each change is written to the
// file at once with ctx.write, as one small edit (../edit.js), and named for the agent and for
// undo. While an agent run works, OSW Studio sets data-busy and the controls are hidden.

import * as THREE from 'three';
import { load, resolve, turnVec } from '../scene.js';
import { setFields, duplicateObject, addObject, deleteObject, renameObject, scaleObject, freeId, num } from '../edit.js';
import { verbs } from '../engine.js';
import { meshes, boundsOf, stage, fit, viewDirection, FOV, BACKGROUND } from '../render.js';
import { Orbit } from './orbit.js';

const DARK_BACKGROUND = '#262626';
const FIRST_VIEW = 'front-right';

const $ = (id) => document.getElementById(id);
const root = document.documentElement;
const stageEl = $('stage');
const canvas = $('canvas');
const notice = $('notice');
const problemsEl = $('problems');
const problemsTitle = $('problems-title');
const problemsSection = $('problems-section');
const objectsEl = $('objects');
const detail = $('detail');
const detailTitle = $('detail-title');
const detailLines = $('detail-lines');
const viewButtons = [...document.querySelectorAll('#views button[data-view]')];

function say(text, problem = false) {
  notice.hidden = !text;
  notice.textContent = text ?? '';
  notice.classList.toggle('problem', problem);
}

let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
} catch {
  say('This browser could not start WebGL, which the scene is drawn with.', true);
  throw new Error('WebGL is not available');
}
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;

const camera = new THREE.PerspectiveCamera(FOV, 1, 0.01, 1000);
const raycaster = new THREE.Raycaster();

let scene = new THREE.Scene();
/** One group per object, named by its id. */
let groups = [];
let bounds = new THREE.Box3();
/** The box drawn around the selected object. */
let marks = [];
/** The document as last drawn: { path, text, version }. */
let drawn = null;
/** The scene as last drawn, and where everything in it was placed. */
let data = null;
let placed = new Map();
let editing = false;
/** What dragging an object does with Edit on: move, turn or scale. */
let mode = 'move';
let selected = null;
/** The document the camera was last set for: a change to the same one leaves the view alone. */
let framedFor = null;
/** Counts reads, so an answer that arrives after a newer one was asked for is dropped. */
let turn = 0;

let pending = false;
let frame = 0;
let fallback = 0;

function draw() {
  pending = false;
  cancelAnimationFrame(frame);
  clearTimeout(fallback);
  renderer.render(scene, camera);
  // For tests that drive the screen, as the data-state, data-selected and data-handle attributes
  // are: the camera, and where the selection and the gizmo are on the canvas.
  root.dataset.camera = camera.position.toArray().map((v) => v.toFixed(3)).join(',');
  // Where the selected object's top centre is on the canvas, in CSS pixels.
  const group = selected && groups.find((g) => g.name === selected);
  if (group) {
    const box = new THREE.Box3().setFromObject(group);
    const top = new THREE.Vector3((box.min.x + box.max.x) / 2, box.max.y, (box.min.z + box.max.z) / 2).project(camera);
    root.dataset.selectedAt = `${Math.round((top.x + 1) / 2 * canvas.clientWidth)},${Math.round((1 - top.y) / 2 * canvas.clientHeight)}`;
  } else {
    delete root.dataset.selectedAt;
  }
  // Where the gizmo's centre is, while it is on an object.
  if (gizmo.object) {
    const c = pivot.position.clone().project(camera);
    root.dataset.pivotAt = `${Math.round((c.x + 1) / 2 * canvas.clientWidth)},${Math.round((1 - c.y) / 2 * canvas.clientHeight)}`;
  } else {
    delete root.dataset.pivotAt;
  }
}

/** Draws on the next frame. A hidden tab has no frames, so a timer stands behind it. */
function invalidate() {
  if (pending) return;
  pending = true;
  frame = requestAnimationFrame(draw);
  fallback = setTimeout(draw, 150);
}

const orbit = new Orbit(camera, canvas, invalidate);

function resize() {
  const width = stageEl.clientWidth;
  const height = stageEl.clientHeight;
  if (!width || !height) return;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  invalidate();
}
new ResizeObserver(resize).observe(stageEl);
resize();

const cssColor = (name) => getComputedStyle(root).getPropertyValue(name).trim();

function dispose(object) {
  object.traverse((o) => {
    o.geometry?.dispose();
    for (const m of [].concat(o.material ?? [])) m.dispose();
    if (o.isLight) o.dispose?.();
  });
}

function build(data) {
  detachGizmo();
  dispose(scene);
  marks = [];
  scene = new THREE.Scene();
  scene.background = new THREE.Color(ctx.theme === 'dark' ? DARK_BACKGROUND : BACKGROUND);
  const resolved = resolve(data);
  placed = resolved.placed;
  groups = meshes(resolved.solids, data.materials);
  for (const g of groups) scene.add(g);
  bounds = boundsOf(groups);
  if (!groups.length) return;
  const { extent } = stage(scene, bounds, bounds.getCenter(new THREE.Vector3()));
  const reach = Math.max(extent, 0.05);
  camera.near = reach / 500;
  camera.far = reach * 200;
  camera.updateProjectionMatrix();
  orbit.limit(reach / 50, reach * 40);
}

/** Puts `box` in view, from `direction` or from where the camera is now. */
function frameOn(box, direction) {
  if (box.isEmpty()) return;
  const sphere = box.getBoundingSphere(new THREE.Sphere());
  const radius = Math.max(sphere.radius, 0.05);
  const half = (FOV * Math.PI) / 360;
  const fitHalf = camera.aspect < 1 ? Math.atan(Math.tan(half) * camera.aspect) : half;
  const dir = direction ?? camera.position.clone().sub(orbit.target).normalize();
  fit(camera, box, sphere.center, dir, radius / Math.sin(fitHalf));
  orbit.set(sphere.center);
  orbit.apply();
}

/** An object's box with room around it for what holds it, as a picture of one object has. */
function boxOf(id) {
  const group = groups.find((g) => g.name === id);
  if (!group) return null;
  const box = new THREE.Box3().setFromObject(group);
  return box.expandByScalar(Math.max(...box.getSize(new THREE.Vector3()).toArray()) * 0.6);
}

function pressView(name) {
  for (const b of viewButtons) b.setAttribute('aria-pressed', String(b.dataset.view === name));
  // A picture is taken from the view last chosen here.
  if (name) $('picture-view').value = name;
}

function mark() {
  for (const m of marks) {
    scene.remove(m);
    m.geometry.dispose();
    m.material.dispose();
  }
  marks = [];
  const around = (id, color) => {
    const group = groups.find((g) => g.name === id);
    if (!group) return;
    const helper = new THREE.Box3Helper(new THREE.Box3().setFromObject(group).expandByScalar(0.004), new THREE.Color(color));
    scene.add(helper);
    marks.push(helper);
  };
  if (selected) around(selected, cssColor('--accent'));
  invalidate();
}

function item(className, lines, onPress) {
  const li = document.createElement('li');
  if (className) li.className = className;
  const body = document.createElement(onPress ? 'button' : 'div');
  if (onPress) {
    body.type = 'button';
    body.addEventListener('click', onPress);
  }
  for (const [cls, text] of lines) {
    if (!text) continue;
    const span = document.createElement('span');
    span.className = cls;
    span.textContent = `${text} `;
    body.appendChild(span);
  }
  li.appendChild(body);
  return li;
}

function count(title, label, n) {
  title.textContent = `${label} `;
  const span = document.createElement('span');
  span.className = 'count';
  span.textContent = String(n);
  title.appendChild(span);
}

function listErrors(errors) {
  problemsEl.replaceChildren();
  problemsSection.hidden = false;
  count(problemsTitle, 'Does not load', errors.length);
  root.dataset.errors = String(errors.length);
  for (const e of errors) problemsEl.appendChild(item('problem', [['id', `line ${e.line}`], ['what', e.text]], null));
}

/** The objects in tree order: each followed by what stands on it, with its depth. */
function tree(objects) {
  const ids = new Set(objects.map((o) => o.id));
  const parentOf = (o) => (o.on && ids.has(o.on.split('.')[0]) ? o.on.split('.')[0] : null);
  const out = [];
  const seen = new Set();
  const visit = (o, depth) => {
    if (seen.has(o.id)) return;
    seen.add(o.id);
    out.push({ o, depth });
    for (const child of objects) if (parentOf(child) === o.id) visit(child, depth + 1);
  };
  for (const o of objects) if (!parentOf(o)) visit(o, 0);
  for (const o of objects) visit(o, 0);
  return out;
}

async function listObjects(data) {
  const outline = await verbs.show({ doc: drawn, target: null, options: {} });
  const whatOf = new Map(data.objects.map((o, i) => [o.id, (outline.lines?.[i] ?? '').split('   ')[1] ?? '']));
  objectsEl.replaceChildren();
  root.dataset.objects = String(data.objects.length);
  for (const { o, depth } of tree(data.objects)) {
    // The id alone: the selected object's parts and size are in its detail below.
    const li = item('', [['id', o.id]], () => choose(o.id, true));
    li.firstChild.dataset.object = o.id;
    li.firstChild.title = whatOf.get(o.id);
    li.dataset.depth = String(depth);
    li.style.setProperty('--depth', String(depth));
    if (editing) li.draggable = true;
    objectsEl.appendChild(li);
  }
  current();
}

function current() {
  for (const b of objectsEl.querySelectorAll('button')) b.setAttribute('aria-current', String(b.dataset.object === selected));
}

async function describe() {
  detail.hidden = !selected;
  if (!selected || !drawn) return;
  const shown = await verbs.show({ doc: drawn, target: selected, options: {} });
  detailTitle.textContent = selected;
  detailLines.textContent = shown.lines ? shown.lines.join('\n') : shown.error ?? '';
}

/** Selects an object, or nothing. `bring` turns the camera to it. */
function choose(id, bring = false) {
  selected = id && groups.some((g) => g.name === id) ? id : null;
  root.dataset.selected = selected ?? '';
  ctx.select(selected ? [selected] : []);
  mark();
  current();
  void describe();
  renderEditor();
  if (bring && selected) {
    pressView(null);
    frameOn(boxOf(selected));
  }
}

async function refresh() {
  const mine = ++turn;
  const path = ctx.document;
  let file;
  try {
    file = await ctx.read(path);
  } catch {
    if (mine !== turn) return;
    root.dataset.state = 'missing';
    say(`There is no file ${path}.`, true);
    return;
  }
  if (mine !== turn) return;
  const text = file.text ?? '';
  const loaded = load(text);
  const errors = loaded.errors;
  if (!loaded.scene) {
    data = null;
    drawn = null;
    renderEditor();
    root.dataset.state = 'unloaded';
    say(groups.length ? `${path} does not load. This is the last version that did.` : `${path} does not load.`, true);
    listErrors(errors);
    return;
  }
  drawn = { path, text, version: file.version };
  data = loaded.scene;
  build(data);
  if (framedFor !== path) {
    framedFor = path;
    pressView(FIRST_VIEW);
    frameOn(bounds, viewDirection(FIRST_VIEW));
  }
  if (selected && !groups.some((g) => g.name === selected)) choose(null);
  // The file loads again: what was wrong with it goes.
  problemsSection.hidden = true;
  root.dataset.errors = '0';
  await listObjects(data);
  if (mine !== turn) return;
  mark();
  void describe();
  say(data.objects.length ? null : 'The scene has no objects yet.');
  root.dataset.state = 'ready';
  root.dataset.shown = path;
  renderEditor();
}

/* ---------- Editing ---------- */

const editToggle = $('edit-toggle');
const editor = $('editor');
const fields = $('fields');
const objectActions = $('object-actions');
const editHint = $('edit-hint');
const exportStl = $('export-stl');

/** Changes go to the file one at a time, each on the version the last one made. */
let saving = Promise.resolve();

function editError(message) {
  editHint.className = message ? 'error' : 'hint';
  editHint.textContent = message || 'Drag an object to move it. Drop it on another to stand it there.';
}

/**
 * Applies `edit` to the file's text as it is when the edit's turn comes, writes the result and
 * draws it. An edit made while an earlier one is still saving so builds on that one. An edit that
 * names something new (a copy's id) returns its own `label` and `select`.
 */
function save(edit, label, select) {
  saving = saving.then(async () => {
    if (!drawn) return;
    const result = edit(drawn.text);
    if (result.error) {
      editError(result.error);
      return;
    }
    if (result.text === drawn.text) return;
    try {
      await ctx.write(drawn.path, result.text, { base: drawn.version, label: result.label ?? label });
      editError('');
      const chosen = 'select' in result ? result.select : select;
      if (chosen !== undefined) selected = chosen;
    } catch (e) {
      editError(e.message);
    }
    await refresh();
    choose(selected);
  });
  return saving;
}

/** Ids of what stands on `id`, and on those, all the way up. */
function carriedBy(id) {
  const out = new Set();
  const walk = (of) => {
    for (const o of data.objects) if (o.on && o.on.split('.')[0] === of && !out.has(o.id)) { out.add(o.id); walk(o.id); }
  };
  walk(id);
  return out;
}

/**
 * The fields that put object `id` with its base centre at world (x, z) on `target` (an object id,
 * or null for the ground), keeping the way it faces.
 */
function placement(id, x, z, target) {
  const o = data.objects.find((v) => v.id === id);
  const now = placed.get(id);
  const worldTurn = now ? now.turn : (o.turn ?? 0);
  if (!target) {
    const y = o.on ? 0 : o.at[1];
    return { on: undefined, at: [num(x), num(y), num(z)], turn: worldTurn ? num(worldTurn) : undefined };
  }
  const t = placed.get(target);
  const [lx, lz] = turnVec(x - t.origin[0], z - t.origin[2], -t.turn);
  const turnOn = worldTurn - t.turn;
  return { on: target, at: [num(lx), num(lz)], turn: Math.abs(turnOn) > 1e-9 ? num(turnOn) : undefined };
}

/** The object whose top is under world (x, z), other than `skip`, or null for the ground. */
function surfaceUnder(x, z, skip) {
  const down = new THREE.Raycaster(new THREE.Vector3(x, 1000, z), new THREE.Vector3(0, -1, 0));
  const hits = down.intersectObjects(groups.filter((g) => !skip.has(g.name)), true);
  const hit = hits.find((h) => h.face && h.face.normal.clone().transformDirection(h.object.matrixWorld).y > 0.5);
  return hit ? hit.object.parent.name : null;
}

function field(label, control) {
  const l = document.createElement('label');
  l.textContent = label;
  if (control.id) l.htmlFor = control.id;
  fields.append(l, control);
}

function numberInput(id, value, onCommit, step = '0.01') {
  const input = document.createElement('input');
  input.type = 'number';
  input.step = step;
  input.id = id;
  input.value = String(value);
  input.addEventListener('change', () => {
    const v = Number(input.value);
    if (input.value === '' || !Number.isFinite(v)) return editError('a number is needed');
    onCommit(v);
  });
  return input;
}

function triple(id, values, onCommit) {
  const box = document.createElement('div');
  box.className = values.length === 2 ? 'xyz two' : 'xyz';
  box.id = id;
  const axes = values.length === 2 ? ['x', 'z'] : ['x', 'y', 'z'];
  const inputs = values.map((v, i) => numberInput(`${id}-${i}`, v, () => onCommit(inputs.map((x) => Number(x.value)))));
  inputs.forEach((input, i) => {
    input.setAttribute('aria-label', axes[i]);
    input.placeholder = axes[i];
  });
  box.append(...inputs);
  return box;
}

function select(id, options, value, onCommit) {
  const s = document.createElement('select');
  s.id = id;
  for (const [v, label] of options) {
    const opt = document.createElement('option');
    opt.value = v;
    opt.textContent = label;
    s.appendChild(opt);
  }
  s.value = value;
  s.addEventListener('change', () => onCommit(s.value));
  return s;
}

/** The panel for the selected object, or for nothing. */
function renderEditor() {
  editToggle.setAttribute('aria-pressed', String(editing));
  // Every change is saved as it is made; Done ends editing.
  editToggle.textContent = editing ? 'Done' : 'Edit';
  $('shelf-text').textContent = editing ? 'Editing. Each change is saved as you make it.' : 'You can move, turn and resize objects here.';
  $('modes').hidden = !editing;
  root.toggleAttribute('data-editing', editing);
  for (const b of document.querySelectorAll('#modes [data-mode]')) b.setAttribute('aria-checked', String(b.dataset.mode === mode));
  for (const li of objectsEl.querySelectorAll('li[data-depth]')) li.draggable = editing;
  attachGizmo();
  editor.hidden = !editing || !data;
  exportStl.disabled = !selected;
  $('picture-selected').disabled = !selected;
  if (editor.hidden) return;
  fields.replaceChildren();
  const o = selected && data.objects.find((v) => v.id === selected);
  objectActions.hidden = !o;
  fields.hidden = !o;
  if (!o) return;
  const id = o.id;

  const name = document.createElement('input');
  name.id = 'field-id';
  name.value = id;
  name.addEventListener('change', () => {
    const next = name.value.trim();
    if (next && next !== id) void save((text) => renameObject(text, id, next), `renamed ${id} to ${next}`, next);
  });
  field('Id', name);

  const blocked = carriedBy(id);
  const surfaces = [['', 'the ground'], ...data.objects.filter((v) => v.id !== id && !blocked.has(v.id)).map((v) => [v.id, v.id])];
  field('Stands on', select('field-on', surfaces, o.on ? o.on.split('.')[0] : '', (target) => {
    const at = placed.get(id).origin;
    void save((text) => setFields(text, id, placement(id, at[0], at[2], target || null)), target ? `put ${id} on ${target}` : `put ${id} on the ground`);
  }));

  field(o.on ? 'Position (x, z on it)' : 'Position (x, y, z)', triple('field-at', o.at, (at) => void save((text) => setFields(text, id, { at }), `moved ${id}`)));
  field('Turn (degrees)', numberInput('field-turn', o.turn ?? 0, (v) => void save((text) => setFields(text, id, { turn: v ? v : undefined }), `turned ${id} to ${num(v)}°`), '5'));
  field('Tilt (x, z degrees)', triple('field-tilt', o.tilt ?? [0, 0], (tilt) => {
    const t2 = tilt.map((v) => num(v));
    void save((text) => setFields(text, id, { tilt: t2[0] || t2[1] ? t2 : undefined }), `tilted ${id} to [${t2.join(', ')}]`);
  }));
  const scaleBox = document.createElement('div');
  scaleBox.className = 'apply';
  const scaleInputs = triple('field-scale', [1, 1, 1], () => {});
  const apply = document.createElement('button');
  apply.type = 'button';
  apply.textContent = 'Apply';
  apply.addEventListener('click', () => {
    const f = [...scaleInputs.querySelectorAll('input')].map((i) => Number(i.value));
    if (f.every((v) => v === 1)) return;
    void save((text) => scaleObject(text, id, f), `scaled ${id} by [${f.map((v) => num(v)).join(', ')}]`);
  });
  scaleBox.append(scaleInputs, apply);
  field('Scale (x, y, z)', scaleBox);

  if (o.shape) {
    const resize = (patch) => void save((text) => setFields(text, id, patch), `resized ${id}`);
    if (o.shape === 'box') field('Size (w, h, d)', triple('field-size', o.size, (size) => resize({ size })));
    if (o.shape === 'cylinder') field('Radius, height', triple('field-size', [o.radius, o.height], ([radius, height]) => resize({ radius, height })));
    if (o.shape === 'sphere') field('Radius', numberInput('field-size', o.radius, (radius) => resize({ radius })));
  }

  const materials = [['', 'none'], ...[...data.materials.keys()].map((k) => [k, k])];
  field('Material', select('field-material', materials, o.material ?? '', (m) => void save((text) => setFields(text, id, { material: m || undefined }), `set ${id}'s material to ${m || 'none'}`)));
}

editToggle.addEventListener('click', () => {
  editing = !editing;
  editError('');
  renderEditor();
});
for (const b of document.querySelectorAll('#modes [data-mode]')) {
  b.addEventListener('click', () => {
    mode = b.dataset.mode;
    renderEditor();
  });
}

/* ---------- Standing one object on another from the list ---------- */

/** Stands object `id` on `target` (or the ground): where it is, if that is over the target; else in its middle. */
function standOn(id, target) {
  if (!drawn || id === target) return;
  if (target && carriedBy(id).has(target)) return editError(`\`${target}\` stands on \`${id}\`; it cannot also hold it`);
  const now = placed.get(id).origin;
  let x = now[0];
  let z = now[2];
  // Over the target, whatever else is between: it stays where it is. Off it: its middle.
  const over = (g) => new THREE.Raycaster(new THREE.Vector3(x, 1000, z), new THREE.Vector3(0, -1, 0)).intersectObject(g, true).length > 0;
  if (target && !over(groups.find((g) => g.name === target))) {
    const middle = new THREE.Box3().setFromObject(groups.find((g) => g.name === target)).getCenter(new THREE.Vector3());
    x = middle.x;
    z = middle.z;
  }
  void save((text) => setFields(text, id, placement(id, x, z, target)), target ? `put ${id} on ${target}` : `put ${id} on the ground`, id);
}

let listDragged = null;
const clearDrop = () => { for (const el of document.querySelectorAll('.drop-target')) el.classList.remove('drop-target'); };
const dropZone = (e) => e.target.closest('#objects li[data-depth], [data-drop="ground"]');
document.getElementById('side').addEventListener('dragstart', (e) => {
  const li = e.target.closest?.('#objects li[data-depth]');
  if (!li || !editing || ctx.busy) return;
  listDragged = li.firstChild.dataset.object;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', listDragged);
});
document.getElementById('side').addEventListener('dragover', (e) => {
  const zone = listDragged && dropZone(e);
  if (!zone) return;
  e.preventDefault();
  clearDrop();
  zone.classList.add('drop-target');
});
document.getElementById('side').addEventListener('dragleave', (e) => {
  if (!e.relatedTarget || !document.getElementById('side').contains(e.relatedTarget)) clearDrop();
});
document.getElementById('side').addEventListener('drop', (e) => {
  const zone = listDragged && dropZone(e);
  clearDrop();
  const id = listDragged;
  listDragged = null;
  if (!zone) return;
  e.preventDefault();
  standOn(id, zone.dataset.drop === 'ground' ? null : zone.firstChild.dataset.object);
});
document.getElementById('side').addEventListener('dragend', () => { listDragged = null; clearDrop(); });

$('duplicate').addEventListener('click', () => {
  if (!selected || !drawn) return;
  const id = selected;
  const now = placed.get(id);
  const box = new THREE.Box3().setFromObject(groups.find((g) => g.name === id));
  const step = box.getSize(new THREE.Vector3()).x + 0.05;
  const o = data.objects.find((v) => v.id === id);
  const fieldsAt = placement(id, now.origin[0] + step, now.origin[2], o.on ? o.on.split('.')[0] : null);
  void save((text) => {
    const next = freeId(text, id);
    return { ...duplicateObject(text, id, next, fieldsAt), label: `duplicated ${id} as ${next}`, select: next };
  });
});

$('delete').addEventListener('click', () => {
  if (!selected || !drawn) return;
  const id = selected;
  void save((text) => deleteObject(text, id), `deleted ${id}`, null);
});

const SHAPES = {
  box: { shape: 'box', size: [0.4, 0.4, 0.4] },
  cylinder: { shape: 'cylinder', radius: 0.15, height: 0.4 },
  sphere: { shape: 'sphere', radius: 0.15 },
};
for (const b of document.querySelectorAll('[data-add]')) {
  b.addEventListener('click', () => {
    if (!drawn) return;
    const shape = b.dataset.add;
    // Where the person is looking, on whatever is under that point.
    const x = orbit.target.x;
    const z = orbit.target.z;
    const target = surfaceUnder(x, z, new Set());
    let fieldsAt;
    if (target) {
      const t = placed.get(target);
      const [lx, lz] = turnVec(x - t.origin[0], z - t.origin[2], -t.turn);
      fieldsAt = { on: target, at: [num(lx), num(lz)] };
    } else {
      fieldsAt = { at: [num(x), 0, num(z)] };
    }
    void save((text) => {
      const id = freeId(text, shape);
      return { ...addObject(text, { id, ...SHAPES[shape], ...fieldsAt }), label: `added ${id}`, select: id };
    });
  });
}

$('export-glb').addEventListener('click', () => {
  ctx.export({ verb: 'export', type: 'model/gltf-binary' }).catch((e) => say(e.message, true));
});
exportStl.addEventListener('click', () => {
  if (selected) ctx.export({ verb: 'export', type: 'model/stl', target: selected }).catch((e) => say(e.message, true));
});
/** A picture through the render verb, as `modeller render --view … --width … --height …` makes it. */
function picture(target) {
  const [width, height] = $('picture-size').value.split('x').map(Number);
  const view = $('picture-view').value;
  ctx.export({ verb: 'render', type: 'image/png', target, name: `${(ctx.document.split('/').pop() || 'scene').replace(/\.scene\.json$|\.json$/, '')}-${view}`, options: { view, width, height } })
    .catch((e) => say(e.message, true));
}
$('picture-scene').addEventListener('click', () => picture(null));
$('picture-selected').addEventListener('click', () => { if (selected) picture(selected); });

/* ---------- Gizmo ---------- */

// three.js's handles on the selected object: arrows to move, rings to rotate, boxes to scale, as the
// mode says. They hold a pivot at the object's base; on release the pivot's change is written.
const gizmo = new THREE.TransformControls(camera, canvas);
gizmo.setSize(0.85);
// Whole degrees; with Shift held, 15° steps.
const snap = (shift) => gizmo.setRotationSnap(((shift ? 15 : 1) * Math.PI) / 180);
snap(false);
window.addEventListener('keydown', (e) => { if (e.key === 'Shift') snap(true); });
window.addEventListener('keyup', (e) => { if (e.key === 'Shift') snap(false); });
const gizmoHelper = gizmo.getHelper();
const pivot = new THREE.Object3D();
const GIZMO_MODES = { move: 'translate', turn: 'rotate', scale: 'scale' };
/** The gizmo's drag in progress: { id, carried, start: Matrix4, startPosition, moving }. */
let handling = null;
let gizmoUsed = false;

function detachGizmo() {
  gizmo.detach();
  scene.remove(gizmoHelper);
  scene.remove(pivot);
}

/** Puts the handles on the selected object, when editing; takes them away otherwise. */
function attachGizmo() {
  detachGizmo();
  const entry = selected && placed.get(selected);
  if (!editing || ctx.busy || !entry || !data) return;
  const o = entry.object;
  pivot.position.fromArray(entry.origin);
  pivot.quaternion.setFromEuler(new THREE.Euler(((o.tilt?.[0] ?? 0) * Math.PI) / 180, (entry.turn * Math.PI) / 180, ((o.tilt?.[1] ?? 0) * Math.PI) / 180, 'YXZ'));
  pivot.scale.set(1, 1, 1);
  pivot.updateMatrix();
  scene.add(pivot);
  scene.add(gizmoHelper);
  gizmo.attach(pivot);
  gizmo.setMode(GIZMO_MODES[mode]);
  gizmo.setSpace(mode === 'move' ? 'world' : 'local');
  // Something standing on another takes its height from it: no up and down arrow.
  gizmo.showY = !(mode === 'move' && o.on);
  invalidate();
}

gizmo.addEventListener('change', () => invalidate());
// The handle under the pointer: a grab cursor, and the name on the canvas (X, Y, Z, XY, …).
gizmo.addEventListener('axis-changed', (e) => {
  canvas.dataset.handle = e.value ?? '';
  canvas.style.cursor = e.value ? 'grab' : '';
});
gizmo.addEventListener('dragging-changed', (e) => { orbit.enabled = !e.value; });
gizmo.addEventListener('mouseDown', () => {
  if (!selected) return;
  gizmoUsed = true;
  pivot.updateMatrix();
  const ids = new Set([selected, ...carriedBy(selected)]);
  handling = {
    id: selected,
    carried: ids,
    start: pivot.matrix.clone(),
    startPosition: pivot.position.clone(),
    moving: groups.filter((g) => (mode === 'scale' ? g.name === selected : ids.has(g.name))),
  };
});
gizmo.addEventListener('objectChange', () => {
  if (!handling) return;
  // A handle pulled past the centre would turn the object inside out: it stops at a twentieth.
  if (mode === 'scale') pivot.scale.set(Math.max(0.05, pivot.scale.x), Math.max(0.05, pivot.scale.y), Math.max(0.05, pivot.scale.z));
  pivot.updateMatrix();
  showTransformed(handling.moving, pivot.matrix.clone().multiply(handling.start.clone().invert()));
  const e = new THREE.Euler().setFromQuaternion(pivot.quaternion, 'YXZ');
  const deg = (r) => num((r * 180) / Math.PI);
  say(mode === 'turn' ? `Tilt [${deg(e.x)}, ${deg(e.z)}], turn ${deg(e.y)}°` : mode === 'scale' ? `Scale [${num(pivot.scale.x)}, ${num(pivot.scale.y)}, ${num(pivot.scale.z)}]` : null);
});
gizmo.addEventListener('mouseUp', () => {
  const h = handling;
  handling = null;
  say(null);
  if (!h || !drawn || ctx.busy) return void refresh();
  const o = data.objects.find((v) => v.id === h.id);
  if (mode === 'scale') {
    const f = [pivot.scale.x, pivot.scale.y, pivot.scale.z].map((v) => num(v));
    if (f.every((v) => v === 1)) return void refresh();
    return void save((text) => scaleObject(text, h.id, f), `scaled ${h.id} by [${f.join(', ')}]`, h.id);
  }
  if (mode === 'turn') {
    const e = new THREE.Euler().setFromQuaternion(pivot.quaternion, 'YXZ');
    const deg = (r) => num((r * 180) / Math.PI);
    const target = o.on ? placed.get(o.on.split('.')[0]) : null;
    const turn = num(deg(e.y) - (target ? target.turn : 0));
    const tilt = [deg(e.x), deg(e.z)];
    return void save((text) => setFields(text, h.id, { turn: turn ? turn : undefined, tilt: tilt[0] || tilt[1] ? tilt : undefined }), `rotated ${h.id} to turn ${turn}°, tilt [${tilt.join(', ')}]`, h.id);
  }
  const p = pivot.position;
  if (p.distanceTo(h.startPosition) < 1e-6) return void refresh();
  const target = surfaceUnder(p.x, p.z, h.carried);
  const fields = placement(h.id, p.x, p.z, target);
  if (!target && !o.on) fields.at[1] = num(o.at[1] + (p.y - h.startPosition.y));
  const before = o.on?.split('.')[0] ?? null;
  const label = target !== before ? (target ? `put ${h.id} on ${target}` : `put ${h.id} on the ground`) : `moved ${h.id}`;
  void save((text) => setFields(text, h.id, fields), label, h.id);
});

/* ---------- Dragging ---------- */

/** A press on an object with Edit on: { id, x, y, moved, plane, offset, moving, start }. */
let drag = null;
let dragEnded = false;

function pointerRay(e) {
  const rect = canvas.getBoundingClientRect();
  raycaster.setFromCamera(new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1), camera);
  return raycaster;
}

/** Shows the dragged objects transformed by `matrix` until the file is drawn again. */
function showTransformed(groupsToMove, matrix) {
  for (const g of groupsToMove) {
    g.matrixAutoUpdate = false;
    g.matrix.copy(matrix);
    g.matrixWorldNeedsUpdate = true;
  }
}

function endDrag(restore) {
  if (!drag) return;
  if (restore && drag.moving) {
    for (const g of drag.moving) {
      g.matrixAutoUpdate = true;
      g.position.set(0, 0, 0);
      g.rotation.set(0, 0, 0);
      g.scale.set(1, 1, 1);
      g.updateMatrix();
    }
    say(null);
  }
  canvas.classList.remove('dragging');
  orbit.enabled = true;
  drag = null;
  invalidate();
}

canvas.addEventListener('pointerdown', (e) => {
  if (!editing || ctx.busy || e.button !== 0 || !data) return;
  // A handle of the gizmo is under the pointer: the gizmo has it.
  if (gizmo.axis !== null) return;
  const hit = pointerRay(e).intersectObjects(groups, true)[0];
  if (!hit) return;
  const id = hit.object.parent.name;
  if (!placed.get(id)) return;
  // A press on an object moves it; orbiting stays with the empty space around.
  orbit.enabled = false;
  drag = { id, x: e.clientX, y: e.clientY, moved: false };
});

canvas.addEventListener('pointermove', (e) => {
  if (!drag) return;
  if (!drag.moved) {
    if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 4) return;
    drag.moved = true;
    if (selected !== drag.id) choose(drag.id);
    const origin = placed.get(drag.id).origin;
    drag.start = new THREE.Vector3(origin[0], origin[1], origin[2]);
    drag.plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -origin[1]);
    const at = pointerRay(e).ray.intersectPlane(drag.plane, new THREE.Vector3());
    drag.offset = at ? at.sub(drag.start) : new THREE.Vector3();
    const ids = new Set([drag.id, ...carriedBy(drag.id)]);
    drag.carried = ids;
    drag.mode = mode;
    // Scale changes only the object; what stands on it is put back on it when the file is drawn.
    drag.moving = groups.filter((g) => (mode === 'scale' ? g.name === drag.id : ids.has(g.name)));
    canvas.classList.add('dragging');
  }
  const o = drag.start;
  const toOrigin = new THREE.Matrix4().makeTranslation(-o.x, -o.y, -o.z);
  const back = new THREE.Matrix4().makeTranslation(o.x, o.y, o.z);
  if (drag.mode === 'turn') {
    let degrees = (e.clientX - drag.x) * 0.5;
    if (e.shiftKey) degrees = Math.round(degrees / 15) * 15;
    drag.turn = degrees;
    showTransformed(drag.moving, back.multiply(new THREE.Matrix4().makeRotationY((degrees * Math.PI) / 180)).multiply(toOrigin));
    say(`Turn ${num(degrees)}°`);
  } else if (drag.mode === 'scale') {
    const factor = Math.min(20, Math.max(0.05, Math.exp(-(e.clientY - drag.y) * 0.006)));
    drag.factor = factor;
    showTransformed(drag.moving, back.multiply(new THREE.Matrix4().makeScale(factor, factor, factor)).multiply(toOrigin));
    say(`Scale ${num(factor)}×`);
  } else {
    const at = pointerRay(e).ray.intersectPlane(drag.plane, new THREE.Vector3());
    if (!at) return;
    const delta = at.sub(drag.offset).sub(drag.start);
    showTransformed(drag.moving, new THREE.Matrix4().makeTranslation(delta.x, 0, delta.z));
    drag.delta = delta;
  }
  invalidate();
});

canvas.addEventListener('pointerup', (e) => {
  if (!drag) return;
  const d = drag;
  if (!d.moved) {
    // A press without a move: a click, which selects as before.
    orbit.enabled = true;
    drag = null;
    return;
  }
  // The pointerup handler below runs after this one: a drag is not a click.
  dragEnded = true;
  endDrag(false);
  say(null);
  if (ctx.busy) return void refresh();
  if (d.mode === 'turn') {
    if (!d.turn) return void refresh();
    const o = data.objects.find((v) => v.id === d.id);
    const next = num((o.turn ?? 0) + d.turn);
    return void save((text) => setFields(text, d.id, { turn: next ? next : undefined }), `turned ${d.id} to ${next}°`, d.id);
  }
  if (d.mode === 'scale') {
    if (!d.factor || Math.abs(d.factor - 1) < 0.005) return void refresh();
    return void save((text) => scaleObject(text, d.id, d.factor), `scaled ${d.id} by ${num(d.factor)}×`, d.id);
  }
  if (!d.delta) return void refresh();
  const x = d.start.x + d.delta.x;
  const z = d.start.z + d.delta.z;
  const target = surfaceUnder(x, z, d.carried);
  const before = data.objects.find((v) => v.id === d.id).on?.split('.')[0] ?? null;
  const label = target !== before ? (target ? `put ${d.id} on ${target}` : `put ${d.id} on the ground`) : `moved ${d.id}`;
  void save((text) => setFields(text, d.id, placement(d.id, x, z, target)), label, d.id);
}, true);

canvas.addEventListener('pointercancel', () => endDrag(true));

canvas.addEventListener('pointerup', (e) => {
  if (e.button !== 0) return;
  if (dragEnded || gizmoUsed) {
    dragEnded = false;
    gizmoUsed = false;
    return;
  }
  if (orbit.dragged) {
    pressView(null);
    return;
  }
  const rect = canvas.getBoundingClientRect();
  const point = new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
  raycaster.setFromCamera(point, camera);
  const hit = raycaster.intersectObjects(groups, true)[0];
  choose(hit ? hit.object.parent.name : null);
});
canvas.addEventListener('dblclick', () => {
  if (selected) frameOn(boxOf(selected));
});
canvas.addEventListener('wheel', () => pressView(null), { passive: true });

for (const button of viewButtons) {
  button.addEventListener('click', () => {
    pressView(button.dataset.view);
    frameOn(bounds, viewDirection(button.dataset.view));
  });
}
document.querySelector('#views button[data-fit]').addEventListener('click', () => {
  pressView(null);
  frameOn((selected && boxOf(selected)) || bounds);
});

ctx.on('changed', ({ path }) => {
  if (path === ctx.document) void refresh();
});
ctx.on('document', () => {
  selected = null;
  root.dataset.selected = '';
  detail.hidden = true;
  void refresh();
});
ctx.on('busy', () => {
  // The agent starts: a drag in progress is put back, and the controls hide (screen.css).
  if (ctx.busy) {
    endDrag(true);
    handling = null;
  }
  attachGizmo();
});
ctx.on('theme', () => {
  scene.background = new THREE.Color(ctx.theme === 'dark' ? DARK_BACKGROUND : BACKGROUND);
  mark();
});

await refresh();

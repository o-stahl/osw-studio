// Pictures and files of a scene: `render` draws it with WebGL in the engine's worker, `export`
// writes it as glTF (.glb) or STL. Loaded only by those verbs, so `validate` and `check`, which run
// on every write, never parse three.js. The screen (screen/screen.js) builds its view from the same
// meshes, ground and lights, so what a person turns around is what a picture shows.

import * as THREE from 'three';

/** Where the camera looks from, as a direction towards the camera. The scene's front faces +z. */
const VIEWS = {
  'front-right': [1, 0.75, 1.35],
  'front-left': [-1, 0.75, 1.35],
  'back-right': [1, 0.75, -1.35],
  'back-left': [-1, 0.75, -1.35],
  front: [0, 0.2, 1],
  back: [0, 0.2, -1],
  right: [1, 0.2, 0],
  left: [-1, 0.2, 0],
  top: [0, 1, 0.0001],
};
export const VIEW_NAMES = Object.keys(VIEWS);

export const FOV = 35;
export const BACKGROUND = '#eeeeea';

/** The direction towards the camera for a named view. */
export function viewDirection(view) {
  return new THREE.Vector3(...VIEWS[view]).normalize();
}

const radians = (deg) => (deg * Math.PI) / 180;

/** The meshes of `solids`, one group per object, each mesh named by its id ("table.top"). */
export function meshes(solids, materials) {
  const made = new Map();
  const materialOf = (name) => {
    if (!made.has(name)) {
      const m = materials.get(name) ?? { color: '#b8b8b8', roughness: 0.7, metalness: 0 };
      made.set(name, new THREE.MeshStandardMaterial({ name: name ?? 'default', color: m.color, roughness: m.roughness, metalness: m.metalness }));
    }
    return made.get(name);
  };
  const groups = new Map();
  for (const s of solids) {
    let geometry;
    let y;
    if (s.shape === 'box') {
      const [w, h, d] = s.dims.size;
      geometry = new THREE.BoxGeometry(w, h, d);
      y = s.base[1] + h / 2;
    } else if (s.shape === 'cylinder') {
      geometry = new THREE.CylinderGeometry(s.dims.radius, s.dims.radius, s.dims.height, 48);
      y = s.base[1] + s.dims.height / 2;
    } else {
      geometry = new THREE.SphereGeometry(s.dims.radius, 48, 24);
      y = s.base[1] + s.dims.radius;
    }
    const mesh = new THREE.Mesh(geometry, materialOf(s.material));
    mesh.name = s.part ? `${s.object}.${s.part}` : s.object;
    if (s.pose) {
      // Tilted: the true position and rotation, not the upright outline the check uses.
      mesh.position.fromArray(s.pose.center);
      mesh.quaternion.fromArray(s.pose.quaternion);
    } else {
      mesh.position.set(s.base[0], y, s.base[2]);
      mesh.rotation.y = radians(s.turn);
    }
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    if (!groups.has(s.object)) groups.set(s.object, Object.assign(new THREE.Group(), { name: s.object }));
    groups.get(s.object).add(mesh);
  }
  return [...groups.values()];
}

export function boundsOf(objects) {
  const box = new THREE.Box3();
  for (const o of objects) box.expandByObject(o);
  return box;
}

let renderer = null;
let canvas = null;

/** The renderer, kept between renders: a WebGL context is slow to make. */
function rendererFor(width, height) {
  if (!renderer) {
    canvas = new OffscreenCanvas(width, height);
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
  }
  renderer.setPixelRatio(1);
  renderer.setSize(width, height, false);
  return renderer;
}

/**
 * The ground and the lights of a scene whose objects span `all`, lit towards `center`. The ground
 * shows only shadows, so a gap under something floating shows as a shadow apart from it.
 */
export function stage(scene, all, center) {
  const extent = all.getBoundingSphere(new THREE.Sphere()).radius;
  const middle = all.getCenter(new THREE.Vector3());
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShadowMaterial({ opacity: 0.2 }));
  ground.rotation.x = -Math.PI / 2;
  ground.scale.setScalar(Math.max(extent * 8, 4));
  ground.position.set(middle.x, 0, middle.z);
  ground.receiveShadow = true;
  scene.add(ground);

  scene.add(new THREE.HemisphereLight('#ffffff', '#8a8a80', 1.6));
  const sun = new THREE.DirectionalLight('#ffffff', 2.2);
  const reach = Math.max(extent, 1) * 1.5;
  sun.position.set(center.x + reach * 0.5, center.y + reach * 2, center.z + reach * 0.8);
  sun.target.position.copy(center);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, { left: -reach, right: reach, top: reach, bottom: -reach, near: 0.01, far: reach * 6 });
  sun.shadow.bias = -0.0005;
  scene.add(sun, sun.target);
  return { ground, extent };
}

/** The camera distance at which `box` fills the picture, found by projecting its corners. */
export function fit(camera, box, center, dir, distance) {
  const corners = [];
  for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) corners.push(new THREE.Vector3(x, y, z));
  for (let i = 0; i < 6; i++) {
    camera.position.copy(center).addScaledVector(dir, distance);
    camera.lookAt(center);
    camera.updateMatrixWorld();
    const reach = Math.max(...corners.map((c) => {
      const p = c.clone().project(camera);
      return Math.max(Math.abs(p.x), Math.abs(p.y));
    }));
    if (!Number.isFinite(reach) || reach <= 0) break;
    distance *= 0.15 + 0.85 * (reach / 0.88);
  }
  camera.position.copy(center).addScaledVector(dir, distance);
  camera.lookAt(center);
}

/**
 * A picture of the scene, framed on `focus` (an object, a part, or everything), with room around a
 * single object for what holds it.
 */
export async function picture(solids, materials, { focus, view, width, height, type }) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(BACKGROUND);
  const groups = meshes(solids, materials);
  for (const g of groups) scene.add(g);
  const all = boundsOf(groups);
  const framed = focus ? boundsOf(groups.flatMap((g) => g.children.filter((m) => m.name === focus || g.name === focus))) : all.clone();
  if (focus) framed.expandByScalar(Math.max(...framed.getSize(new THREE.Vector3()).toArray()) * 0.6);

  const sphere = framed.getBoundingSphere(new THREE.Sphere());
  const radius = Math.max(sphere.radius, 0.05);
  const { ground, extent } = stage(scene, all, sphere.center);

  const aspect = width / height;
  const camera = new THREE.PerspectiveCamera(FOV, aspect, Math.max(radius / 100, 0.001), radius * 100 + extent * 10);
  const half = radians(FOV / 2);
  const fitHalf = aspect < 1 ? Math.atan(Math.tan(half) * aspect) : half;
  fit(camera, framed, sphere.center, viewDirection(view), radius / Math.sin(fitHalf));

  const r = rendererFor(width, height);
  r.render(scene, camera);
  const blob = await canvas.convertToBlob(type === 'image/jpeg' ? { type, quality: 0.88 } : { type });
  for (const g of groups) g.traverse((o) => o.geometry?.dispose());
  ground.geometry.dispose();
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * The scene, or one object of it, as a file. glTF keeps metres, y up and the materials. STL has no
 * units or materials; slicers read millimetres with z up, so it is written that way.
 */
export async function file(solids, materials, { focus, type }) {
  const groups = meshes(solids, materials).filter((g) => !focus || g.name === focus || g.children.some((m) => m.name === focus));
  if (focus && focus.includes('.')) for (const g of groups) g.children = g.children.filter((m) => m.name === focus);
  const root = new THREE.Group();
  root.name = 'scene';
  for (const g of groups) root.add(g);
  if (type === 'model/gltf-binary') {
    const glb = await new THREE.GLTFExporter().parseAsync(root, { binary: true });
    return new Uint8Array(glb);
  }
  root.rotation.x = Math.PI / 2;
  root.scale.setScalar(1000);
  root.updateMatrixWorld(true);
  const view = new THREE.STLExporter().parse(root, { binary: true });
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

import { describe, it, expect } from 'vitest';
import { modellerFile, MODELLER_DIR } from './fixtures';

type Engine = {
  validate: (doc: { path: string; text: string }) => Array<{ line: number; text: string }>;
  check: (doc: { path: string; text: string }) => Promise<{ findings: Array<{ id: string; level: string; code: string; text: string; hint?: string }>; summary: string }>;
  verbs: { show: (r: { doc: { path: string; text: string }; target: string | null }) => Promise<{ lines?: string[]; error?: string }> };
};

const engine = (await import(`${MODELLER_DIR}/engine.js`)) as Engine;
const doc = (text: string) => ({ path: '/t.scene.json', text });
const scene = (objects: string, materials = '{}') => doc(`{ "format": "scene/1", "materials": ${materials}, "objects": [\n${objects}\n] }`);

const TABLE = `{ "id": "table", "at": [0, 0, 0], "parts": [
  { "id": "top", "shape": "box", "size": [1.6, 0.04, 0.9], "at": [0, 0.71, 0] },
  { "id": "leg-1", "shape": "box", "size": [0.06, 0.71, 0.06], "at": [-0.74, 0, -0.39] },
  { "id": "leg-2", "shape": "box", "size": [0.06, 0.71, 0.06], "at": [0.74, 0, -0.39] },
  { "id": "leg-3", "shape": "box", "size": [0.06, 0.71, 0.06], "at": [-0.74, 0, 0.39] },
  { "id": "leg-4", "shape": "box", "size": [0.06, 0.71, 0.06], "at": [0.74, 0, 0.39] }
] }`;

async function problems(d: { path: string; text: string }) {
  expect(engine.validate(d)).toEqual([]);
  return (await engine.check(d)).findings;
}

describe('modeller validate', () => {
  it('accepts the shipped example, comments and trailing commas', () => {
    expect(engine.validate(doc(modellerFile('examples/dining.scene.json')))).toEqual([]);
    expect(engine.validate(doc('{\n  // a scene\n  "format": "scene/1",\n  "objects": [ { "id": "a", "shape": "sphere", "radius": 1, "at": [0, 0, 0] }, ],\n}'))).toEqual([]);
  });

  it('names the line of a syntax error, and a missing comma by the line it belongs to', () => {
    const errors = engine.validate(doc('{\n  "format": "scene/1",\n  "objects": [\n    { "id": "a", "shape": "box", "size": [1, 1, 1] }\n    { "id": "b", "shape": "box", "size": [1, 1, 1] }\n  ]\n}'));
    expect(errors).toEqual([{ line: 4, text: 'missing `,` at the end of line 4' }]);
  });

  it('refuses unknown names with the valid ones, on the line that has them', () => {
    const errors = engine.validate(scene(`{ "id": "mug", "shape": "cone", "radius": 0.04, "material": "teak" }`, '{ "oak": { "color": "#9a6b3f" } }'));
    expect(errors.map((e) => e.line)).toEqual([2, 2]);
    expect(errors.map((e) => e.text)).toEqual([
      'no shape `cone`; shapes: `box`, `cylinder`, `sphere`',
      'no material `teak`; materials: `oak`',
    ]);
  });

  it('refuses an unknown key, a duplicate id and a reference to nothing', () => {
    const errors = engine.validate(scene([
      '{ "id": "mug", "shape": "cylinder", "radius": 0.04, "height": 0.1, "colour": "red" },',
      '{ "id": "mug", "shape": "sphere", "radius": 0.1 },',
      '{ "id": "cup", "shape": "sphere", "radius": 0.1, "on": "tabel" }',
    ].join('\n')));
    expect(errors.map((e) => `${e.line} ${e.text}`)).toEqual([
      expect.stringMatching(/^2 unknown key "colour" in `mug`/),
      '3 two objects are called `mug` (lines 2 and 3)',
      '4 "on": no object `tabel`; objects: `mug`, `mug`',
    ]);
  });

  it('says "at" is [x, z] with "on", and reports objects standing on each other in a circle', () => {
    const errors = engine.validate(scene([
      '{ "id": "a", "shape": "box", "size": [1, 1, 1], "on": "b", "at": [0, 1, 0] },',
      '{ "id": "b", "shape": "box", "size": [1, 1, 1], "on": "a" }',
    ].join('\n')));
    expect(errors.map((e) => e.text)).toEqual([
      'with "on", "at" is [x, z]: the height comes from `b`. For a height of its own, leave "on" out',
      'objects stand on each other in a circle: a → b → a',
    ]);
  });

  // In a test with six models this was the commonest reason a write was refused: 12 of 16.
  it('reads [x, 0, z] on something as [x, z], for an object and for a part', async () => {
    const two = scene([TABLE + ',', '{ "id": "mug", "shape": "cylinder", "radius": 0.04, "height": 0.1, "on": "table", "at": [0.3, 0.1] },',
      '{ "id": "lamp", "on": "table", "at": [-0.3, 0], "parts": [ { "id": "base", "shape": "cylinder", "radius": 0.08, "height": 0.02 }, { "id": "stem", "shape": "cylinder", "radius": 0.01, "height": 0.3, "on": "base", "at": [0.02, 0.01] } ] }'].join('\n'));
    const three = doc(two.text.replace('"at": [0.3, 0.1]', '"at": [0.3, 0, 0.1]').replace('"at": [-0.3, 0]', '"at": [-0.3, 0, 0]').replace('"at": [0.02, 0.01]', '"at": [0.02, 0.0, 0.01]'));
    expect(three.text).not.toBe(two.text);
    expect(engine.validate(three)).toEqual([]);
    expect((await engine.verbs.show({ doc: three, target: null })).lines).toEqual((await engine.verbs.show({ doc: two, target: null })).lines);
    expect((await engine.verbs.show({ doc: three, target: 'lamp' })).lines).toEqual((await engine.verbs.show({ doc: two, target: 'lamp' })).lines);
    expect((await engine.verbs.show({ doc: three, target: 'mug' })).lines?.[0]).toBe('mug   cylinder r 0.04 h 0.1   on table at [0.3, 0.1] → [0.3, 0.75, 0.1]');
    expect((await engine.check(three)).findings).toEqual([]);
  });

  it('still refuses a height on something: [x, y, z] with a y that is not 0, and four numbers', () => {
    const at = (value: string) => engine.validate(scene([TABLE + ',', `{ "id": "mug", "shape": "cylinder", "radius": 0.04, "height": 0.1, "on": "table", "at": ${value} }`].join('\n'))).map((e) => e.text);
    const refused = ['with "on", "at" is [x, z]: the height comes from `table`. For a height of its own, leave "on" out'];
    expect(at('[0.3, 0.14, 0.1]')).toEqual(refused);
    expect(at('[0.3, -0.01, 0.1]')).toEqual(refused);
    expect(at('[0.3, 0, 0.1, 0]')).toEqual(refused);
    expect(at('[0.3]')).toEqual(refused);
    expect(at('[0.3, 0.1]')).toEqual([]);
  });

  it('keeps [x, y, z] for what stands on nothing: two numbers there are still refused', () => {
    expect(engine.validate(scene('{ "id": "crate", "shape": "box", "size": [1, 1, 1], "at": [0, 0] }')).map((e) => e.text)).toEqual(['"at" is [x, y, z]; [x, z] is for something with "on"']);
  });

  it('reads a newer format as newer, not as broken', () => {
    expect(engine.validate(doc('{ "format": "scene/2", "objects": [] }'))[0].text).toBe('made with a newer modeller (scene/2); this one reads scene/1');
  });
});

describe('modeller check', () => {
  it('finds nothing wrong in the shipped example', async () => {
    const r = await engine.check(doc(modellerFile('examples/dining.scene.json')));
    expect(r).toEqual({ findings: [], summary: '5 objects, 5 parts' });
  });

  it('reports something floating above a table, with the exact fix', async () => {
    const found = await problems(scene(`${TABLE},\n{ "id": "mug", "shape": "cylinder", "radius": 0.04, "height": 0.1, "at": [0.3, 0.762, 0.1] }`));
    expect(found).toEqual([{ id: 'mug', level: 'problem', code: 'floating', text: 'floats 0.012 m above `table`', hint: 'Replace its "at" with "on": "table", "at": [0.3, 0.1].' }]);
  });

  it('reports a base inside a table top as sunk, not as floating above the ground', async () => {
    const found = await problems(scene(`${TABLE},\n{ "id": "vase", "shape": "cylinder", "radius": 0.06, "height": 0.3, "at": [-0.3, 0.73, 0] }`));
    expect(found.map((f) => [f.id, f.code, f.text])).toEqual([['vase', 'sunk', 'goes 0.02 m into `table.top`']]);
    expect(found[0].hint).toBe('Replace its "at" with "on": "table", "at": [-0.3, 0].');
  });

  it('reports overlap depth as the shortest move that parts them', async () => {
    const found = await problems(scene([
      '{ "id": "a", "shape": "box", "size": [1, 1, 1], "at": [0, 0, 0] },',
      '{ "id": "b", "shape": "box", "size": [1, 1, 1], "at": [0.7, 0, 0] }',
    ].join('\n')));
    expect(found.map((f) => [f.id, f.code, f.text])).toEqual([['b', 'overlap', 'goes 0.3 m into `a`']]);
  });

  it('turns boxes: a turned box that clears its neighbour is not an overlap', async () => {
    const square = '"shape": "box", "size": [1, 1, 1]';
    // Turned 45°, a 1 m box reaches 0.707 m from its centre; at 1.2 m apart from a 1 m box it clears by 0.0x m.
    const clear = await problems(scene(`{ "id": "a", ${square}, "at": [0, 0, 0] },\n{ "id": "b", ${square}, "at": [1.21, 0, 0], "turn": 45 }`));
    expect(clear).toEqual([]);
    const hit = await problems(scene(`{ "id": "a", ${square}, "at": [0, 0, 0] },\n{ "id": "b", ${square}, "at": [1.1, 0, 0], "turn": 45 }`));
    expect(hit.map((f) => f.code)).toEqual(['overlap']);
  });

  it('carries what stands on an object when the object turns', async () => {
    const r = await engine.verbs.show({ doc: scene(`${TABLE.replace('"at": [0, 0, 0]', '"at": [0, 0, 0], "turn": 90')},\n{ "id": "mug", "shape": "cylinder", "radius": 0.04, "height": 0.1, "on": "table", "at": [0.5, 0] }`), target: 'mug' });
    // [0.5, 0] along the table's x axis, turned 90°, is x 0, z -0.5.
    expect(r.lines![0]).toBe('mug   cylinder r 0.04 h 0.1   on table at [0.5, 0] → [0, 0.75, -0.5] turn 90');
  });

  it('reports a centre past the edge of what it stands on', async () => {
    const found = await problems(scene(`${TABLE},\n{ "id": "book", "shape": "box", "size": [0.2, 0.03, 0.3], "on": "table", "at": [0.85, 0] }`));
    expect(found.map((f) => [f.id, f.code, f.text])).toEqual([['book', 'off-edge', 'stands on `table`, but its centre is 0.05 m past the edge']]);
  });

  it('reports a part that does not touch the rest of its object', async () => {
    const found = await problems(scene(TABLE.replace('"size": [0.06, 0.71, 0.06], "at": [0.74, 0, -0.39]', '"size": [0.06, 0.69, 0.06], "at": [0.74, 0, -0.39]')));
    expect(found.map((f) => [f.id, f.code, f.text])).toEqual([['table', 'not-joined', 'part leg-2 does not touch the rest of `table` (0.02 m away)']]);
  });

  it('leaves alone what is mounted, and reports below the ground with the raised position', async () => {
    const found = await problems(scene([
      '{ "id": "lamp", "shape": "sphere", "radius": 0.1, "at": [0, 1.8, 0], "mounted": true },',
      '{ "id": "post", "shape": "box", "size": [0.1, 1, 0.1], "at": [2, -0.05, 0] }',
    ].join('\n')));
    expect(found).toEqual([{ id: 'post', level: 'problem', code: 'below-ground', text: 'goes 0.05 m below the ground', hint: 'Raise it: "at": [2, 0, 0].' }]);
  });

  it('notes a material nothing uses', async () => {
    const r = await engine.check(scene('{ "id": "a", "shape": "box", "size": [1, 1, 1] }', '{ "walnut": { "color": "#5a3a22" } }'));
    expect(r.findings).toEqual([{ id: 'walnut', level: 'note', code: 'unused-material', text: 'material `walnut` is not used' }]);
  });
});

describe('what an export says it wrote', () => {
  it('gives the size in the file\'s own units and axes, so nobody has to open the file', async () => {
    const { exportedSize } = (await import(`${MODELLER_DIR}/engine.js`)) as { exportedSize: (solids: unknown[], type: string) => string };
    const { load, resolve } = (await import(`${MODELLER_DIR}/scene.js`)) as { load: (t: string) => { scene: unknown }; resolve: (s: unknown) => { solids: Array<{ object: string }> } };
    const { solids } = resolve(load(modellerFile('examples/dining.scene.json')).scene);
    const table = solids.filter((s) => s.object === 'table');
    expect(exportedSize(table, 'model/stl')).toBe('1600 × 900 × 750 mm (x × y × z, z up)');
    expect(exportedSize(table, 'model/gltf-binary')).toBe('1.6 × 0.75 × 0.9 m (x × y × z, y up)');
    expect(exportedSize(solids, 'model/gltf-binary')).toBe('2.4 × 0.86 × 1.7 m (x × y × z, y up)');
  });
});

describe('modeller show', () => {
  it('prints one line per object with where it ended up', async () => {
    const r = await engine.verbs.show({ doc: doc(modellerFile('examples/dining.scene.json')), target: null });
    expect(r.lines!.slice(0, 3)).toEqual([
      'rug   box 2.4 × 0.01 × 1.7   at [0, 0, 0]   linen',
      'table   5 parts, 1.6 × 0.75 × 0.9 m   on rug at [0, 0] → [0, 0.01, 0]   oak',
      'plate   cylinder r 0.13 h 0.02   on table at [0.3, 0.1] → [0.3, 0.76, 0.1]   glaze',
    ]);
  });

  it('answers an unknown id with the ids there are', async () => {
    const r = await engine.verbs.show({ doc: doc(modellerFile('examples/dining.scene.json')), target: 'chair' });
    expect(r).toEqual({ error: 'no object `chair`; objects: `rug`, `table`, `plate`, `mug`, `fruit`' });
  });
});

describe('tilt', () => {
  const resolveOf = async (t: string) => {
    const { load, resolve } = (await import(`${MODELLER_DIR}/scene.js`)) as { load: (t: string) => { scene: unknown; errors: unknown[] }; resolve: (s: unknown) => { placed: Map<string, { solids: Array<{ y0: number; y1: number; footprint: { points: number[][] }; pose?: { center: number[]; quaternion: number[] } }> }> } };
    const l = load(t);
    expect(l.errors).toEqual([]);
    return resolve(l.scene).placed;
  };
  const round = (v: number[]) => v.map((x) => Math.round(x * 1000) / 1000 + 0);

  it('is read as [x, z] degrees, and refused otherwise, and on a part', () => {
    expect(engine.validate(scene('{ "id": "a", "shape": "box", "size": [1, 1, 1], "at": [0, 0, 0], "tilt": [0, 15] }'))).toEqual([]);
    expect(engine.validate(scene('{ "id": "a", "shape": "box", "size": [1, 1, 1], "at": [0, 0, 0], "tilt": 15 }')).map((e) => e.text)).toEqual(['"tilt" is degrees about the x and z axes, before "turn": "tilt": [0, 15]']);
    expect(engine.validate(scene('{ "id": "a", "at": [0, 0, 0], "parts": [ { "id": "p", "shape": "box", "size": [1, 1, 1], "tilt": [0, 15] } ] }')).map((e) => e.text)[0]).toMatch(/^unknown key "tilt" in `p`; a part has/);
  });

  it('turns a box on its side about its base centre: it takes up that space, and the check says it goes below the ground', async () => {
    const text = scene('{ "id": "plank", "shape": "box", "size": [1, 2, 0.5], "at": [0, 0, 0], "tilt": [0, 90] }');
    const s = (await resolveOf(text.text)).get('plank')!.solids[0];
    expect(round([s.y0, s.y1])).toEqual([-0.5, 0.5]);
    const xs = s.footprint.points.map((p) => p[0]);
    expect(round([Math.min(...xs), Math.max(...xs)])).toEqual([-2, 0]);
    expect(round(s.pose!.center)).toEqual([-1, 0, 0]);
    expect(round(s.pose!.quaternion)).toEqual([0, 0, 0.707, 0.707]);
    const found = (await engine.check(text)).findings;
    expect(found).toEqual([{ id: 'plank', level: 'problem', code: 'below-ground', text: 'goes 0.5 m below the ground', hint: 'Raise it: "at": [0, 0.5, 0].' }]);
  });

  it('lets what stands on a tilted object stand on its top', async () => {
    const text = scene(['{ "id": "ramp", "shape": "box", "size": [1, 0.1, 1], "at": [0, 0.2, 0], "tilt": [10, 0], "mounted": true },', '{ "id": "ball", "shape": "sphere", "radius": 0.05, "on": "ramp" }'].join('\n'));
    const placed = await resolveOf(text.text);
    const ball = placed.get('ball')!.solids[0] as unknown as { c: number[]; r: number };
    expect(round([ball.c[1] - ball.r])).toEqual(round([placed.get('ramp')!.solids[0].y1]));
  });

  it('is shown with the object', async () => {
    const shown = await engine.verbs.show({ doc: scene('{ "id": "a", "shape": "box", "size": [1, 1, 1], "at": [0, 1, 0], "turn": 30, "tilt": [0, 15], "mounted": true }'), target: null });
    expect(shown.lines?.[0]).toBe('a   box 1 × 1 × 1   at [0, 1, 0] turn 30 tilt [0, 15]');
  });
});

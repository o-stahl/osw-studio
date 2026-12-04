import { describe, it, expect } from 'vitest';
import { modellerFile, MODELLER_DIR } from './fixtures';

/**
 * The modeller's edits from the screen change only the values they are about. The rest of the
 * file stays byte for byte: comments, spacing, key order, one object per line, so the agent's next
 * `ss` edit still finds the text it remembers.
 */

type Edit = { text?: string; error?: string };
const edit = (await import(`${MODELLER_DIR}/edit.js`)) as {
  setFields: (t: string, id: string, f: Record<string, unknown>) => Edit;
  duplicateObject: (t: string, id: string, newId: string, f: Record<string, unknown>) => Edit;
  addObject: (t: string, f: Record<string, unknown>) => Edit;
  deleteObject: (t: string, id: string) => Edit;
  renameObject: (t: string, id: string, newId: string) => Edit;
  freeId: (t: string, id: string) => string;
  standingOn: (t: string, id: string) => string[];
  scaleObject: (t: string, id: string, factor: number | [number, number, number]) => Edit;
};
const { load } = (await import(`${MODELLER_DIR}/scene.js`)) as { load: (t: string) => { scene: unknown; errors: unknown[] } };
const EXAMPLE = modellerFile('examples/dining.scene.json');
const COMMENTED = EXAMPLE.replace('  "objects": [\n', '  "objects": [ // the room, back to front\n').replace('"material": "glaze" },\n    { "id": "fruit"', '"material": "glaze" }, // the good mug\n    { "id": "fruit"');
const loads = (t: string) => expect(load(t).errors).toEqual([]);
/** The lines that differ between two texts. */
const changed = (a: string, b: string) => {
  const x = a.split('\n'); const y = b.split('\n');
  return y.filter((line, i) => line !== x[i]);
};

describe('setting values of one object', () => {
  it('replaces the value and nothing else', () => {
    const out = edit.setFields(COMMENTED, 'mug', { at: [0.6000000001, 0.3] }).text!;
    loads(out);
    expect(changed(COMMENTED, out)).toEqual(['    { "id": "mug", "shape": "cylinder", "radius": 0.04, "height": 0.1, "on": "table", "at": [0.6, 0.3], "material": "glaze" }, // the good mug']);
  });

  it('adds a key at the end of the object, and removes one with the comma that joined it', () => {
    const turned = edit.setFields(EXAMPLE, 'plate', { turn: 30 }).text!;
    expect(changed(EXAMPLE, turned)).toEqual(['    { "id": "plate", "shape": "cylinder", "radius": 0.13, "height": 0.02, "on": "table", "at": [0.3, 0.1], "material": "glaze", "turn": 30 },']);
    const back = edit.setFields(turned, 'plate', { turn: undefined }).text!;
    expect(back).toBe(EXAMPLE);
    const offGround = edit.setFields(EXAMPLE, 'mug', { on: undefined, at: [0.55, 0.76, 0.25] }).text!;
    loads(offGround);
    expect(changed(EXAMPLE, offGround)).toEqual(['    { "id": "mug", "shape": "cylinder", "radius": 0.04, "height": 0.1, "at": [0.55, 0.76, 0.25], "material": "glaze" },']);
  });

  it('works on an object written over several lines', () => {
    const out = edit.setFields(EXAMPLE, 'table', { turn: 90 }).text!;
    loads(out);
    expect(changed(EXAMPLE, out)).toEqual(['    ] , "turn": 90 },'.replace(' ,', ',')]);
  });

  it('says so for an object that is not there, or a scene that does not load', () => {
    expect(edit.setFields(EXAMPLE, 'sofa', { turn: 1 })).toEqual({ error: 'no object `sofa`' });
    expect(edit.setFields('{ "objects": [', 'mug', { turn: 1 }).error).toMatch(/^the scene does not load: line 1/);
  });
});

describe('duplicating, adding and deleting', () => {
  it('duplicates right after the original, on a line of its own, with a free id', () => {
    const id = edit.freeId(EXAMPLE, 'mug');
    expect(id).toBe('mug-2');
    const out = edit.duplicateObject(EXAMPLE, 'mug', id, { at: [0.7, 0.25] }).text!;
    loads(out);
    const lines = out.split('\n');
    const at = lines.findIndex((l) => l.includes('"id": "mug-2"'));
    expect(lines[at - 1]).toContain('"id": "mug"');
    expect(lines[at]).toBe('    { "id": "mug-2", "shape": "cylinder", "radius": 0.04, "height": 0.1, "on": "table", "at": [0.7, 0.25], "material": "glaze" },');
    expect(edit.freeId(out, 'mug-2')).toBe('mug-3');
  });

  it('adds an object after the last, and into an empty list', () => {
    const out = edit.addObject(EXAMPLE, { id: 'box', shape: 'box', size: [0.5, 0.5, 0.5], at: [1, 0, 0] }).text!;
    loads(out);
    const lines = out.split('\n');
    expect(lines[lines.findIndex((l) => l.includes('"id": "fruit"')) + 1]).toBe('    { "id": "box", "shape": "box", "size": [0.5, 0.5, 0.5], "at": [1, 0, 0] }');
    const empty = edit.addObject('{ "format": "scene/1", "objects": [] }', { id: 'a', shape: 'sphere', radius: 0.1, at: [0, 0, 0] }).text!;
    loads(empty);
    expect(empty).toBe('{ "format": "scene/1", "objects": [\n  { "id": "a", "shape": "sphere", "radius": 0.1, "at": [0, 0, 0] }\n] }');
  });

  it('deletes the first, a middle and the last object, taking only its line and the comma before the last', () => {
    const line = (id: string) => EXAMPLE.split('\n').find((l) => l.includes(`{ "id": "${id}"`))!;
    const rugFree = EXAMPLE.replace('"on": "rug", ', '"at": [0, 0, 0], ');
    const cases: Array<[string, string, string]> = [
      ['rug', rugFree, rugFree.replace(`${line('rug')}\n`, '')],
      ['mug', EXAMPLE, EXAMPLE.replace(`${line('mug')}\n`, '')],
      // The last object takes the comma that joined it; the line before keeps the rest of its text.
      ['fruit', EXAMPLE, EXAMPLE.replace(`${line('mug')}\n${line('fruit')}`, line('mug').replace(/,$/, ''))],
    ];
    for (const [id, text, expected] of cases) {
      const out = edit.deleteObject(text, id).text!;
      loads(out);
      expect(out, id).toBe(expected);
    }
  });

  it('refuses to delete what something stands on, naming them', () => {
    expect(edit.standingOn(EXAMPLE, 'table')).toEqual(['plate', 'mug']);
    expect(edit.deleteObject(EXAMPLE, 'table')).toEqual({ error: '`plate`, `mug` stand on `table`; move or delete them first' });
    expect(edit.deleteObject(EXAMPLE, 'plate')).toEqual({ error: '`fruit` stands on `plate`; move or delete it first' });
  });
});

describe('renaming', () => {
  it('renames the object and every "on" that names it or its parts', () => {
    const text = EXAMPLE.replace('"on": "table", "at": [0.55, 0.25]', '"on": "table.top", "at": [0.55, 0.25]');
    const out = edit.renameObject(text, 'table', 'desk').text!;
    loads(out);
    expect(out).toContain('{ "id": "desk", "on": "rug"');
    expect(out).toContain('"on": "desk", "at": [0.3, 0.1]');
    expect(out).toContain('"on": "desk.top", "at": [0.55, 0.25]');
    expect(out).not.toMatch(/"table/);
    expect(changed(text, out)).toHaveLength(3);
  });

  it('refuses an id that is taken or not an id', () => {
    expect(edit.renameObject(EXAMPLE, 'mug', 'plate')).toEqual({ error: 'there is already an object `plate`' });
    expect(edit.renameObject(EXAMPLE, 'mug', 'Big Mug')).toEqual({ error: 'an id is lowercase letters, digits and -' });
    expect(edit.renameObject(EXAMPLE, 'mug', 'mug')).toEqual({ text: EXAMPLE });
  });
});

describe('scaling', () => {
  const scale = edit.scaleObject;
  it('scales a one-shape object\'s sizes and leaves where it stands', () => {
    const out = scale(EXAMPLE, 'mug', 1.5).text!;
    loads(out);
    expect(changed(EXAMPLE, out)).toEqual(['    { "id": "mug", "shape": "cylinder", "radius": 0.06, "height": 0.15, "on": "table", "at": [0.55, 0.25], "material": "glaze" },']);
  });

  it('scales every part of an object made of parts, and their places in it', () => {
    const out = scale(EXAMPLE, 'table', 2).text!;
    loads(out);
    expect(out).toContain('{ "id": "top",   "shape": "box", "size": [3.2, 0.08, 1.8],   "at": [0, 1.42, 0] }');
    expect(out).toContain('{ "id": "leg-1", "shape": "box", "size": [0.12, 1.42, 0.12], "at": [-1.48, 0, -0.78] }');
    expect(out).toContain('{ "id": "table", "on": "rug", "material": "oak", "parts": [');
  });

  it('scales along each axis: a box\'s size, a table\'s parts and their places', () => {
    expect(changed(EXAMPLE, scale(EXAMPLE, 'rug', [2, 1, 0.5]).text!)).toEqual(['    { "id": "rug", "shape": "box", "size": [4.8, 0.01, 0.85], "at": [0, 0, 0], "material": "linen" },']);
    const wide = scale(EXAMPLE, 'table', [1.5, 1, 1]).text!;
    loads(wide);
    expect(wide).toContain('{ "id": "top",   "shape": "box", "size": [2.4, 0.04, 0.9],   "at": [0, 0.71, 0] }');
    expect(wide).toContain('{ "id": "leg-1", "shape": "box", "size": [0.09, 0.71, 0.06], "at": [-1.11, 0, -0.39] }');
  });

  it('keeps a cylinder round and a sphere a sphere', () => {
    expect(scale(EXAMPLE, 'mug', [2, 1, 1])).toEqual({ error: '`mug` is a cylinder and stays round: scale its x and z by the same amount' });
    expect(changed(EXAMPLE, scale(EXAMPLE, 'mug', [2, 3, 2]).text!)).toEqual(['    { "id": "mug", "shape": "cylinder", "radius": 0.08, "height": 0.3, "on": "table", "at": [0.55, 0.25], "material": "glaze" },']);
    expect(scale(EXAMPLE, 'fruit', [1, 2, 1])).toEqual({ error: '`fruit` is a sphere: scale it by the same amount all round' });
    expect(scale(EXAMPLE, 'fruit', [1, 1, 2])).toEqual({ error: '`fruit` is a sphere: scale it by the same amount all round' });
  });

  it('swaps x and z for a part turned a quarter, and refuses uneven scaling of one turned otherwise', () => {
    const turned = EXAMPLE.replace('{ "id": "leg-1", "shape": "box", "size": [0.06, 0.71, 0.06], "at": [-0.74, 0, -0.39] }', '{ "id": "leg-1", "shape": "box", "size": [0.06, 0.71, 0.1], "at": [-0.74, 0, -0.39], "turn": 90 }');
    expect(scale(turned, 'table', [2, 1, 1]).text).toContain('{ "id": "leg-1", "shape": "box", "size": [0.06, 0.71, 0.2], "at": [-1.48, 0, -0.39], "turn": 90 }');
    const skew = turned.replace('"turn": 90 }', '"turn": 30 }');
    expect(scale(skew, 'table', [2, 1, 1])).toEqual({ error: 'part `leg-1` is turned 30°: scale x and z by the same amount' });
  });

  it('refuses a scale that is not a finite number above 0', () => {
    for (const f of [0, -1, Infinity, NaN]) expect(scale(EXAMPLE, 'mug', f), String(f)).toEqual({ error: 'a scale is a number above 0' });
    expect(scale(EXAMPLE, 'mug', [1, Infinity, 1])).toEqual({ error: 'a scale is a number above 0' });
  });
});

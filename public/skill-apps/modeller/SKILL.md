---
name: modeller
description: 3D scenes as data. Rooms, furniture and objects placed in *.scene.json files, with a check that finds what floats, sinks, overlaps or stands off an edge.
---

# Modeller

A scene is a JSON file whose name ends in `.scene.json`. You write it with `cat`, `ss` or `sed`
like any other file. The `modeller` command reads it:

- `modeller check` lists what is wrong. Run it after every change. "It loads" is not "it is right".
- `modeller show` prints every object with where it ended up. `modeller show <id>` gives one in detail.
- `modeller render` shows you a picture of the scene; `modeller render <id>` frames one object, and
  `--view top` (or `front`, `left`, `back-right`, …) looks from elsewhere. Shadows on the ground
  show what floats. With `--out /renders/room.png` the picture is saved instead.
- `modeller export --out /models/room.glb` writes the scene as glTF, for a page to load with
  three.js or `<model-viewer>`. `--out /print/mug.stl` writes STL for a slicer: millimetres, z up.
- `preview /room.scene.json` opens the scene on the user's screen, where they can turn it around.
  It does not show them `check`'s problems: fixing those is yours. It follows every change you write. `preview /` brings the site back.
- `modeller selection` says which object the user has selected there. The user can also edit the
  scene in that screen; their edits are saved to the file at once, and your next message says
  what they changed. Read the file again before rewriting it whole.
- `modeller --help` lists the commands.

With one scene in the project the path can be left out: `modeller check`.

## The format

```json
{
  "format": "scene/1",
  "materials": {
    "oak":   { "color": "#9a6b3f", "roughness": 0.6 },
    "glaze": { "color": "#f4f1ea" }
  },
  "objects": [
    { "id": "table", "at": [0, 0, 0], "material": "oak", "parts": [
      { "id": "top",   "shape": "box", "size": [1.6, 0.04, 0.9],   "at": [0, 0.71, 0] },
      { "id": "leg-1", "shape": "box", "size": [0.06, 0.71, 0.06], "at": [-0.74, 0, -0.39] }
    ] },
    { "id": "mug", "shape": "cylinder", "radius": 0.04, "height": 0.1, "on": "table", "at": [0.3, 0.1], "material": "glaze" }
  ]
}
```

- Lengths are metres. y is up. The ground is y = 0.
- `"at"` is where the centre of the object's base goes: `[x, y, z]`.
- `"on": "table"` stands it on top of `table`. Then `"at"` is `[x, z]`, measured from the table's own
  `"at"`, and the height comes from the table. Moving or turning the table carries everything on it.
  `"on": "table.top"` names one part.
- `"turn"` is degrees about the vertical axis. `"tilt": [x, z]` leans an object over first, in
  degrees about the x and z axes, about its base centre. `check` treats a tilted object as the
  space it takes up (its outline from above, its lowest to highest point), so it can report an
  overlap a little early near one.
- Shapes: `box` with `"size": [width, height, depth]`, `cylinder` with `"radius"` and `"height"`,
  `sphere` with `"radius"`. Cylinders stand upright.
- An object is one shape, or is made of `"parts"`. A part's `"at"` is measured from its object's
  `"at"`. A part may stand `"on"` another part of the same object.
- `"mounted": true` marks an object held by something the scene does not show (a wall, a wire), so
  it is not reported as floating.
- Ids are lowercase letters, digits and `-`. Comments and trailing commas are allowed.
- One object per line keeps edits small and `rg` useful.

A complete scene: `/.skills/modeller/examples/dining.scene.json`.

## How to work

1. Start from the example, or from the objects the user asked for, with real sizes.
2. Put things on what holds them with `"on"`, rather than working out heights.
3. Run `modeller check`. Fix every problem. A problem's hint gives the exact change. A write that
   would stop a scene loading is refused and the file kept as it was; the reply says what was wrong.
4. Run `modeller show` to confirm positions and sizes, and `modeller render` to see it.

## Where the files go

A scene, a picture and an exported model are ordinary files. Files whose path starts with a
dot-folder (`/.work/room.scene.json`) are never published; everything else is part of the
published site. Keep what is only working material in a dot-folder, and put what the site uses
where the site can load it: a hero image rendered to `/images/hero.png`, a model to `/models/`.

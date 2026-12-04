---
name: skill-authoring
description: How to write a skill app, a tool you and the person use through a shell command and a document file. Read it before making or changing one.
---

# Writing a skill app

A skill app is a folder at `/.skills/<name>/`. It adds one shell command, `<name>`, that reads the
documents the app owns: ordinary files in the project, written with `cat`, `ss` or `sed`. The
command checks them, prints them in outline, and makes pictures and files from them.

Start with `skill new <name>`. It writes a small app that works: run it, then change it into the
one you want. Change one thing at a time and run `<name> check` on an example after each.

## The folder

- `SKILL.md`: what the app is for (the `description:` line is shown in every prompt), the format
  with one short example, and how to work. Keep it short; one default way to work.
- `app.json`: what OSW Studio reads to run it.
- `engine.js`: the code. It may import other files in the folder.
- `examples/`: one complete document. A model copies a good example better than it follows rules.
- `screen/`: the page a person sees a document in (optional; see "The screen").
- `jsonc.js`, in the apps `skill new` makes: a JSON reader that allows comments and trailing
  commas and keeps the line of every value, so an error can name the line. `parse(text)` gives
  `{ ok: true, root }` or `{ ok: false, error: { line, text } }`; a node is
  `{ kind, line, start, end, value }`, `{ kind: 'array', line, start, end, items }` or
  `{ kind: 'object', line, start, end, entries: [{ key, line, start, value }] }`. `start` and `end`
  are offsets in the text (`end` past the last character).

## app.json

```json
{
  "name": "notes",
  "version": "0.1.0",
  "command": "notes",
  "documents": ["**/*.notes.json"],
  "engine": "engine.js",
  "imports": { "lib": "lib/lib.js" },
  "screen": "screen/index.html",
  "verbs": {
    "check": { "summary": "What is wrong", "example": "notes check /a.notes.json" },
    "show":  { "summary": "The document in outline, or one item", "example": "notes show /a.notes.json first" },
    "export": { "summary": "The document as CSV", "example": "notes export --out /a.csv", "out": "required", "limit": 60 }
  }
}
```

- `"name"` is the folder's name. `"command"` cannot be a built-in command.
- `"documents"` are globs. Files in `/.skills/` are never documents.
- `"imports"` maps bare import names to files in the folder, as an import map does.
- `"screen"` names the screen's page. Leave it out for an app only the agent uses.
- A verb with `"out"` writes a file: `"optional"` when `--out` may be given, `"required"` when it
  must. `"limit"` is its time limit in seconds (at most 600).

## engine.js

```js
export function validate(doc) {
  // doc: { path, text }. Returns errors: [{ line, text }]. Empty when the document can be used.
}

export async function check(doc, ctx) {
  // Returns { findings: [{ id, level: 'problem' | 'note', code, text, hint? }], summary: '14 objects' }
}

export const verbs = {
  async show(request, ctx) { return { lines: ['...'] }; },                 // or { error: '...' }
  async render(request, ctx) { return { image: bytes, type, width, height, caption }; },
  async export(request, ctx) { return { file: { type, bytes }, caption }; },
};
```

- `request` is `{ doc, target, options, type }`: the document, the id after its path, the
  `--options` given, and for a verb that makes a file, the media type its `--out` name asks for.
- `validate` runs on every write of a document, so it is quick and reads only the file. Only what
  is wrong inside the file belongs there: syntax, the schema, ids used twice, names that do not
  exist. A write that would make a document that loads stop loading is refused, and the reply
  quotes these errors, so say what is wrong and what would be right.
- `check` finds what loads and is still wrong. It may read other files.
- `ctx.read(path)` gives `{ path, text, version }` (or `bytes`), `ctx.list(glob)` project paths,
  `ctx.asset(path)` a file of the skill's own folder, `ctx.progress(text)` a line while a long verb
  runs.
- The engine runs in a worker with no network, and writes nothing: a verb returns bytes and OSW
  Studio writes them. No clock, and no randomness without a seed in the document: the same files
  give the same result. No timers or animation frames: a hidden tab slows or freezes them.
  OffscreenCanvas, WebGL and WebAssembly are there; Web Audio and `DOMParser` are not.
- Libraries go in the folder at a fixed version (`lib/`), never from a CDN.

OSW Studio does what every app shares: `--help` from app.json, the first line naming the document,
exit status, cutting long output, saving `--out`, and the check after every write. The engine only
answers.

## The document

- **Data, stated outright.** What exists, with what properties, where. Every element carries its
  own values; nothing depends on what came before it.
- **Ids chosen by the author** (`chair-left`, `kick`), the same in the file, in reports and in
  commands. Never generated ids that must be copied.
- **Relations before coordinates**: `"on": "table"` rather than a computed height, resolved by
  the engine and kept in the file, so moving the table moves the mug.
- **One element per line**, so an edit is one line and `rg` finds it.
- **Defaults for everything**; `show` prints the values in effect.
- **The first field names the format and version**: `"format": "notes/1"`.
- **A known format, or a small JSON one.** Comments and trailing commas may be allowed; unknown
  keys and names are errors, since a misspelt key that is ignored runs and is wrong.
- **No code or long text inside JSON strings.** Put it in its own file and name it.
- **Generated output is never edited.** The document is the source; exports are made from it.

## What check reports

`check` is the app's reason to exist: it finds the mistakes that load fine and are wrong (an object
floating, a range that stops short of the data, a caption off screen). List the app's defect
classes before writing the engine.

- One finding per line: the element's id, what is wrong with units, and where the fix is known,
  the fix: `"mug" floats 0.012 m above "table". Give it "on": "table".`
- `problem` for what is wrong, `note` for what may be.
- A summary of what was checked, so a clean result says something: "no problems; checked 14
  objects".
- Pictures inform and numbers verify: a render shows what it looks like, and `check` says whether
  it is right. Never make the agent count or measure from a picture.

## The screen

The screen is what the person sees: `preview /a.notes.json` shows the document in it, in the
preview pane, and it stays there while you write. An app without one works; the person then sees
only what you save as files.

```html
<!-- screen/index.html -->
<link rel="stylesheet" href="./screen.css">
<ul id="items"></ul>
<script type="module" src="./screen.js"></script>
```

```js
// screen/screen.js
import { validate } from '../engine.js';

async function draw() {
  const file = await ctx.read(ctx.document);
  // ... put it on the page
}
ctx.on('changed', ({ path }) => { if (path === ctx.document) draw(); });
await draw();
```

- **One module script and the folder's own stylesheets.** No inline or classic scripts, nothing from
  a URL: the page runs in a frame with no network, and a page that names anything else is refused
  when it is opened, with the reason. Other files of the folder come through `ctx.asset(path)`.
- **`ctx` is the engine's**, as a global: `ctx.read`, `ctx.list`, `ctx.asset`. So import the engine
  and call its functions; the screen and the commands then agree on what a document says.
- **For a screen it also has** `ctx.document` (the path on screen), `ctx.theme` (`light` or `dark`,
  also `data-theme` on `<html>`), `ctx.on('changed', fn)` for a file the screen has read being
  written, `ctx.on('document', fn)` for another document opening in the same screen,
  `ctx.on('theme', fn)`, and `ctx.select(ids)`.
- **Redraw on `changed`, never reload.** Keep the person's view (scroll, zoom, camera) where they
  left it. A document that stops loading keeps the last version that did on screen and says what is
  wrong.
- **Say when the document does not load**, with the line, in the same words the command prints.
  What `check` finds is for the agent, which is told when it writes; show it only where the person
  can act on it.
- **`ctx.select(ids)`** says what the person selected, by the ids the document uses.
  `<name> selection` reports it, and it goes with the person's next message, so they can point and
  say "this one".
- **`ctx.write(path, text, { base, label })`** saves the person's edit at once; there is no Save
  step. `text` is the whole new document, `base` the `version` that `ctx.read` gave (an edit
  made over a change the screen has not seen is refused), `label` a few words ("moved mug") for
  the undo buttons and for the agent, whose next message says what the person changed. OSW Studio
  checks it first: only the app's own documents, and the document must still load. It keeps undo
  and redo for these edits (buttons in the strip, Cmd/Ctrl+Z in the screen). When a second edit can
  come before the first is saved, queue them, and make each from the text and `version` the last
  one left: an edit made from older text but sent with the newer version undoes the one before.
- **Change only the value the person touched.** `jsonc.js` gives each value's `start` and `end` in
  the text: splice the new value in and leave every other character. The agent's next `ss` edit
  then still finds the text it remembers.
- **While an agent run works** `ctx.busy` is true, `<html>` has `data-busy`, `ctx.on('busy', fn)`
  fires, and writes are refused. Hide the controls with CSS (`:root[data-busy] .control { display:
  none }`) and drop a drag in progress.
- **`ctx.export({ verb, type, target, name, options })`** runs one of the app's verbs that make a
  file and hands the person the file as a download. `options` are the verb's options as the
  command line gives them (`{ view: 'top', width: 1920 }` for `--view top --width 1920`): short
  strings, numbers and booleans. Nothing is written to the project.

Say in the app's SKILL.md that `preview <document>` opens the screen and `<name> selection` reads
the selection, as the `skill new` skeleton does.

## Where the files go

Documents and products are ordinary files. A path in a dot-folder (`/.work/…`) is never
published; everything else is part of the published site. Say this in the app's SKILL.md, as the
`skill new` skeleton does.

## Finishing

- Try it as its user would: write a document with a mistake of each class, and see that `check`
  finds each one and its hint fixes it.
- If it has a screen, `preview` a document and write to it: the screen follows without reloading.
- `skill export <name> --out /.work/<name>.zip` saves the app for another project, where
  `skill import /.work/<name>.zip` unpacks it.

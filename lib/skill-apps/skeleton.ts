/**
 * The files `skill new <name>` writes: a skill app that works as it stands, for the agent or a
 * person to change into the one they want. Its documents are `*.<name>.json` lists of items with
 * text; its check finds empty and repeated items. Small enough to read in one go, and it uses every
 * part an app has: SKILL.md, app.json, validate, check, a verb, an example, a second module
 * (`jsonc.js`, a JSON reader that keeps each value's line so an error can name it), and a screen
 * that lists the items, redraws when the file changes and reports what is selected.
 */

const title = (name: string) => name.charAt(0).toUpperCase() + name.slice(1).replace(/-/g, ' ');

/** `jsonc` is the source of the JSON reader the engine imports (skill-authoring's `jsonc.js`). */
export function skeletonFiles(name: string, jsonc: string): Record<string, string> {
  const ext = `.${name}.json`;
  const example = `examples/example${ext}`;
  return {
    'SKILL.md': `---
name: ${name}
description: Lists of items as data, in *${ext} files, with a check that finds empty and repeated items.
---

# ${title(name)}

A document is a JSON file whose name ends in \`${ext}\`. You write it with \`cat\`, \`ss\` or \`sed\`
like any other file. The \`${name}\` command reads it:

- \`${name} check\` lists what is wrong. Run it after every change.
- \`${name} show\` prints the document in outline; \`${name} show <id>\` gives one item.
- \`preview /notes${ext}\` opens the document on the user's screen. It follows every change you
  write. \`preview /\` brings the site back.
- \`${name} selection\` says which item the user has selected there.
- \`${name} --help\` lists the commands.

With one document in the project the path can be left out: \`${name} check\`.

## The format

\`\`\`json
{
  "format": "${name}/1",
  "items": [
    { "id": "first", "text": "The first item" }
  ]
}
\`\`\`

- Ids are lowercase letters, digits and \`-\`, each used once.
- Comments and trailing commas are allowed.
- One item per line keeps edits small and \`rg\` useful.

A complete document: \`/.skills/${name}/${example}\`.

## Where the files go

A document is an ordinary file. Files whose path starts with a dot-folder (\`/.work/notes${ext}\`)
are never published; everything else is part of the published site. Keep what is only working
material in a dot-folder, and put what the site uses where the site can load it.
`,
    'app.json': `${JSON.stringify({
      name,
      version: '0.1.0',
      command: name,
      documents: [`**/*${ext}`],
      engine: 'engine.js',
      screen: 'screen/index.html',
      verbs: {
        check: { summary: 'What is wrong: empty items, repeated text', example: `${name} check /notes${ext}` },
        show: { summary: 'The document in outline, or one item', example: `${name} show /notes${ext} first` },
      },
    }, null, 2)}\n`,
    'engine.js': `// The engine of ${name}: lists of items (\`*${ext}\`, format ${name}/1).
//
// validate  whether a document can be used at all: only the file itself decides, and quickly,
//           because it runs on every write
// check     what is wrong in a document that loads; may read other files with ctx.read
// show      the document in outline, or one item

import { parse } from './jsonc.js';

const FORMAT = '${name}/1';
const ID = /^[a-z0-9][a-z0-9-]*$/;
const tick = (id) => '\`' + id + '\`';

/** A parsed node as a plain value. */
function plain(node) {
  if (node.kind === 'object') return Object.fromEntries(node.entries.map((e) => [e.key, plain(e.value)]));
  if (node.kind === 'array') return node.items.map(plain);
  return node.value;
}

/** Unknown keys are errors: a misspelt key that is ignored runs and is wrong. */
function unknownKeys(node, known, what, errors) {
  for (const e of node.entries) {
    if (!known.includes(e.key)) errors.push({ line: e.line, text: \`unknown key "\${e.key}"; \${what} has \${known.map((k) => \`"\${k}"\`).join(' and ')}\` });
  }
}

/** The document, or null, and what keeps it from loading, each error on its line. */
function load(text) {
  const parsed = parse(text);
  if (!parsed.ok) return { list: null, errors: [parsed.error] };
  const root = parsed.root;
  if (root.kind !== 'object') return { list: null, errors: [{ line: root.line, text: \`a document is an object: { "format": "\${FORMAT}", "items": [] }\` }] };
  const errors = [];
  unknownKeys(root, ['format', 'items'], 'a document', errors);
  const field = (key) => root.entries.find((e) => e.key === key);
  const format = field('format');
  if (format?.value.value !== FORMAT) errors.push({ line: format?.line ?? root.line, text: \`"format" is "\${FORMAT}"\` });
  const items = field('items');
  if (items?.value.kind !== 'array') {
    errors.push({ line: items?.line ?? root.line, text: '"items" is a list: [{ "id": "first", "text": "..." }]' });
    return { list: null, errors };
  }
  const seen = new Map();
  items.value.items.forEach((node, i) => {
    if (node.kind !== 'object') return errors.push({ line: node.line, text: \`item \${i + 1} is an object with "id" and "text"\` });
    unknownKeys(node, ['id', 'text'], 'an item', errors);
    const item = plain(node);
    if (typeof item.id !== 'string' || !ID.test(item.id)) return errors.push({ line: node.line, text: \`item \${i + 1}: "id" is lowercase letters, digits and -\` });
    if (seen.has(item.id)) errors.push({ line: node.line, text: \`the id \${tick(item.id)} is used twice (first on line \${seen.get(item.id)})\` });
    else seen.set(item.id, node.line);
    if (typeof item.text !== 'string') errors.push({ line: node.line, text: \`\${tick(item.id)}: "text" is a string\` });
  });
  return { list: errors.length ? null : plain(root), errors };
}

export function validate(doc) {
  return load(doc.text).errors;
}

export async function check(doc) {
  const { list } = load(doc.text);
  if (!list) return { findings: [], summary: 'nothing: the document does not load' };
  const findings = [];
  const byText = new Map();
  for (const item of list.items) {
    const text = item.text.trim();
    if (!text) {
      findings.push({ id: item.id, level: 'problem', code: 'empty', text: 'has no text', hint: 'Give it a "text", or remove it.' });
      continue;
    }
    const first = byText.get(text.toLowerCase());
    if (first) findings.push({ id: item.id, level: 'note', code: 'repeated', text: \`has the same text as \${tick(first)}\` });
    else byText.set(text.toLowerCase(), item.id);
  }
  const n = list.items.length;
  return { findings, summary: \`\${n} item\${n === 1 ? '' : 's'}\` };
}

export const verbs = {
  async show(request) {
    const { list } = load(request.doc.text);
    if (!list) return { error: 'the document does not load' };
    if (request.target) {
      const item = list.items.find((i) => i.id === request.target);
      if (!item) return { error: \`no item \${tick(request.target)}; items: \${list.items.map((i) => tick(i.id)).join(', ')}\` };
      return { lines: [\`\${item.id}: \${item.text}\`] };
    }
    return { lines: list.items.map((i) => \`\${i.id.padEnd(12)} \${i.text}\`) };
  },
};
`,
    'jsonc.js': jsonc,
    'screen/index.html': `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title(name)}</title>
<style>
  /* OSW Studio's theme arrives as data-theme on <html>: "light" or "dark". */
  :root { --bg: #fafafa; --text: #1a1a1a; --muted: #666; --line: #dedede; --pick: rgba(221, 91, 34, 0.14); }
  :root[data-theme="dark"] { --bg: #171717; --text: #f5f5f5; --muted: #a3a3a3; --line: #3d3d3d; --pick: rgba(245, 121, 63, 0.18); }
  body { margin: 0; padding: 12px; background: var(--bg); color: var(--text); font: 14px/1.45 system-ui, sans-serif; }
  #status { margin: 0 0 8px; color: var(--muted); }
  ul { list-style: none; margin: 0; padding: 0; }
  li { border-top: 1px solid var(--line); }
  button { display: block; width: 100%; padding: 8px; border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
  button[aria-current="true"] { background: var(--pick); }
  small { display: block; padding: 0 8px 8px; color: var(--muted); }
  input { display: block; width: calc(100% - 16px); margin: 0 8px 8px; padding: 4px 6px; font: inherit; color: inherit; background: var(--bg); border: 1px solid var(--line); border-radius: 4px; }
  /* While an agent run works, OSW Studio sets data-busy: the controls go, so nothing is in its way. */
  :root[data-busy] input { display: none; }
</style>
</head>
<body>
<p id="status" role="status"></p>
<ul id="items"></ul>
<script type="module" src="./screen.js"></script>
</body>
</html>
`,
    'screen/screen.js': `// The screen of ${name}: what a person sees a document in. It runs in a frame with no network,
// built from this folder alone: one module script, stylesheets of the folder, nothing from a URL.
//
// \`ctx\` is the engine's (ctx.read, ctx.list, ctx.asset) and, for a screen, also:
//   ctx.document              the path of the document on screen
//   ctx.on('changed', fn)     a file this screen has read was written: fn({ path })
//   ctx.on('document', fn)    another document was opened in this screen
//   ctx.select(ids)           what the person selected, which \`${name} selection\` reports
//   ctx.write(path, text, { base, label })
//                             saves the person's edit: the whole new text, the version ctx.read
//                             gave, and a few words for undo and for the agent
//   ctx.busy, ctx.on('busy')  an agent run is working; data-busy is set on <html> as well
//
// The engine's own functions are imported, so the screen and the commands agree on what a
// document says. An edit changes only the value it is about (jsonc.js gives each value's start
// and end), so the agent's next edit still finds the text it remembers.

import { validate, check, verbs } from '../engine.js';
import { parse } from '../jsonc.js';

const items = document.getElementById('items');
const status = document.getElementById('status');
let selected = null;
/** The document as last read: { text, version }. */
let shownFile = null;

/** Item \`id\`'s "text" value in the parsed document, with where it is in the text. */
function textNode(source, id) {
  const parsed = parse(source);
  const list = parsed.ok && parsed.root.entries.find((e) => e.key === 'items');
  const item = list && list.value.items.find((n) => n.entries.some((e) => e.key === 'id' && e.value.value === id));
  return (item && item.entries.find((e) => e.key === 'text')?.value) || null;
}

/** The text with item \`id\`'s "text" replaced, every other character as it was. */
function withText(source, id, text) {
  const value = textNode(source, id);
  return value ? source.slice(0, value.start) + JSON.stringify(text) + source.slice(value.end) : null;
}

async function draw() {
  const path = ctx.document;
  let file;
  try {
    file = await ctx.read(path);
  } catch {
    status.textContent = 'There is no file ' + path + '.';
    items.replaceChildren();
    return;
  }
  const doc = { path, text: file.text };
  shownFile = { text: file.text, version: file.version };
  const errors = validate(doc);
  if (errors.length) {
    // The last version that loaded stays on screen; what is wrong is said above it.
    status.textContent = path + ' does not load: line ' + errors[0].line + ', ' + errors[0].text;
    return;
  }
  const { findings, summary } = await check(doc, ctx);
  const shown = await verbs.show({ doc, target: null, options: {} });
  status.textContent = findings.length ? findings.length + ' to look at' : 'No problems; checked ' + summary;
  items.replaceChildren(...shown.lines.map((line) => {
    const id = line.split(' ')[0];
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = line;
    button.setAttribute('aria-current', String(id === selected));
    button.addEventListener('click', () => {
      selected = id;
      ctx.select([id]);
      void draw();
    });
    item.append(button);
    if (id === selected) {
      // The selected item's text, to change: saved when the field is left or Enter is pressed.
      const field = document.createElement('input');
      field.value = textNode(shownFile.text, id)?.value ?? '';
      field.setAttribute('aria-label', 'Text of ' + id);
      field.addEventListener('change', async () => {
        const next = withText(shownFile.text, id, field.value);
        if (next === null) return;
        try {
          await ctx.write(ctx.document, next, { base: shownFile.version, label: 'changed the text of ' + id });
        } catch (e) {
          status.textContent = 'Not saved: ' + e.message;
        }
        void draw();
      });
      item.append(field);
    }
    for (const f of findings.filter((x) => x.id === id)) {
      const note = document.createElement('small');
      note.textContent = f.text + (f.hint ? ' ' + f.hint : '');
      item.append(note);
    }
    return item;
  }));
}

ctx.on('changed', ({ path }) => {
  if (path === ctx.document) void draw();
});
ctx.on('document', () => {
  selected = null;
  void draw();
});

await draw();
`,
    [example]: `{
  "format": "${name}/1",
  "items": [
    { "id": "first",  "text": "The first item" },
    { "id": "second", "text": "The second item" }
  ]
}
`,
  };
}

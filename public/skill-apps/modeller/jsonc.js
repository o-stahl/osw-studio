// JSON as people and models write it: comments and trailing commas are accepted, everything else is
// strict JSON. Every value keeps the line it starts on, so an error can point at the line the
// agent wrote, and where it starts and ends in the text, so a screen can change one value and
// leave every other character as it was.
//
// parse(text) returns { ok: true, root } or { ok: false, error: { line, text } }.
// A node is { kind, line, start, end, value } for strings, numbers, booleans and null;
// { kind: 'array', line, start, end, items } and
// { kind: 'object', line, start, end, entries: [{ key, line, start, value }] }, where an entry's
// start is where its key's opening quote is. `text.slice(node.start, node.end)` is the value as written.

export function parse(text) {
  const p = new Parser(text);
  try {
    p.skip();
    const root = p.value();
    p.skip();
    if (p.i < p.text.length) p.fail(`unexpected text after the end of the document: \`${p.peekWord()}\``);
    return { ok: true, root };
  } catch (err) {
    if (err && err.jsonc) return { ok: false, error: { line: err.line, text: err.message } };
    throw err;
  }
}

class Parser {
  constructor(text) {
    this.text = text;
    this.i = 0;
    this.line = 1;
    // Where the last complete value ended, for "missing comma" messages.
    this.lastEnd = 1;
  }

  fail(message, line = this.line) {
    const err = new Error(message);
    err.jsonc = true;
    err.line = line;
    throw err;
  }

  peekWord() {
    const m = /^[^\s,:{}[\]]{1,24}/.exec(this.text.slice(this.i));
    return m ? m[0] : this.text[this.i];
  }

  /** Whitespace and comments. */
  skip() {
    const t = this.text;
    for (;;) {
      const c = t[this.i];
      if (c === '\n') { this.line++; this.i++; continue; }
      if (c === ' ' || c === '\t' || c === '\r' || c === '﻿') { this.i++; continue; }
      if (c === '/' && t[this.i + 1] === '/') {
        while (this.i < t.length && t[this.i] !== '\n') this.i++;
        continue;
      }
      if (c === '/' && t[this.i + 1] === '*') {
        const start = this.line;
        const end = t.indexOf('*/', this.i + 2);
        if (end === -1) this.fail('a `/*` comment is never closed with `*/`', start);
        for (let k = this.i; k < end; k++) if (t[k] === '\n') this.line++;
        this.i = end + 2;
        continue;
      }
      return;
    }
  }

  value() {
    const t = this.text;
    const c = t[this.i];
    const line = this.line;
    const start = this.i;
    if (c === undefined) this.fail('the document ends where a value was expected');
    let node;
    if (c === '{') node = this.object();
    else if (c === '[') node = this.array();
    else if (c === '"') node = { kind: 'string', line, value: this.string() };
    else if (c === "'") this.fail('strings use double quotes: "like this"');
    else if (c === '-' || (c >= '0' && c <= '9')) node = this.number();
    else if (t.startsWith('true', this.i)) { this.i += 4; node = { kind: 'boolean', line, value: true }; }
    else if (t.startsWith('false', this.i)) { this.i += 5; node = { kind: 'boolean', line, value: false }; }
    else if (t.startsWith('null', this.i)) { this.i += 4; node = { kind: 'null', line, value: null }; }
    else this.fail(`expected a value, found \`${this.peekWord()}\``);
    this.lastEnd = this.line;
    node.start = start;
    node.end = this.i;
    return node;
  }

  object() {
    const line = this.line;
    this.i++;
    const entries = [];
    const seen = new Map();
    for (;;) {
      this.skip();
      const c = this.text[this.i];
      if (c === '}') { this.i++; return { kind: 'object', line, entries }; }
      if (c === undefined) this.fail(`the object that starts on line ${line} is never closed with \`}\``, line);
      if (entries.length > 0) {
        if (c !== ',') this.missingComma('}');
        this.i++;
        this.skip();
        if (this.text[this.i] === '}') { this.i++; return { kind: 'object', line, entries }; }
      }
      const keyLine = this.line;
      const keyStart = this.i;
      const k = this.text[this.i];
      if (k === "'") this.fail('keys use double quotes: "like this"');
      if (k !== '"') {
        const word = this.peekWord();
        this.fail(/^[A-Za-z_$][\w$-]*$/.test(word) ? `keys need double quotes: "${word}"` : `expected a key in double quotes, found \`${word}\``);
      }
      const key = this.string();
      if (seen.has(key)) this.fail(`"${key}" appears twice in this object (lines ${seen.get(key)} and ${keyLine})`, keyLine);
      seen.set(key, keyLine);
      this.skip();
      if (this.text[this.i] !== ':') this.fail(`expected \`:\` after "${key}"`);
      this.i++;
      this.skip();
      const value = this.value();
      entries.push({ key, line: keyLine, start: keyStart, value });
    }
  }

  array() {
    const line = this.line;
    this.i++;
    const items = [];
    for (;;) {
      this.skip();
      const c = this.text[this.i];
      if (c === ']') { this.i++; return { kind: 'array', line, items }; }
      if (c === undefined) this.fail(`the list that starts on line ${line} is never closed with \`]\``, line);
      if (items.length > 0) {
        if (c !== ',') this.missingComma(']');
        this.i++;
        this.skip();
        if (this.text[this.i] === ']') { this.i++; return { kind: 'array', line, items }; }
      }
      items.push(this.value());
    }
  }

  missingComma(closer) {
    if (this.line > this.lastEnd) this.fail(`missing \`,\` at the end of line ${this.lastEnd}`, this.lastEnd);
    this.fail(`expected \`,\` or \`${closer}\`, found \`${this.peekWord()}\``);
  }

  string() {
    const t = this.text;
    const start = this.line;
    let out = '';
    this.i++;
    for (;;) {
      const c = t[this.i];
      if (c === undefined || c === '\n') this.fail('a string is not closed with `"` on the line it starts', start);
      if (c === '"') { this.i++; return out; }
      if (c === '\\') {
        const e = t[this.i + 1];
        const map = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
        if (e in map) { out += map[e]; this.i += 2; continue; }
        if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(t.slice(this.i + 2, this.i + 6))) {
          out += String.fromCharCode(parseInt(t.slice(this.i + 2, this.i + 6), 16));
          this.i += 6;
          continue;
        }
        this.fail(`\`\\${e ?? ''}\` is not an escape JSON knows`);
      }
      out += c;
      this.i++;
    }
  }

  number() {
    const line = this.line;
    const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(this.text.slice(this.i));
    if (!m) this.fail(`\`${this.peekWord()}\` is not a number`);
    const after = this.text[this.i + m[0].length];
    if (after !== undefined && /[\w.]/.test(after)) this.fail(`\`${this.peekWord()}\` is not a number`);
    this.i += m[0].length;
    return { kind: 'number', line, value: Number(m[0]) };
  }
}

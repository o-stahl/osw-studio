/**
 * Where a skill app's screen runs: a sandboxed frame inside a sandboxed wrapper frame of ours.
 *
 * The screen's page is the skill's code, shown to a person, so unlike the engine it is a visible
 * document. Its policy allows scripts, styles and media from blob and data URLs only, so nothing it
 * loads leaves the tab. A frame's own policy does not stop it navigating itself away, though, and a
 * navigation can carry data in its address. The wrapper is what stops that: a frame's navigations
 * are judged by its parent's `frame-src`, and the wrapper's is `'none'`.
 * (Tested in Chromium, Firefox and WebKit: docs/superpowers/specs/2026-12-03-skill-apps-probes/.)
 * WebRTC and DNS prefetch are not covered: the screen is closed to ordinary traffic, not sealed.
 *
 *   host → wrapper   `screen:start` { html, title }  once, then  `screen:post` { data }
 *   wrapper → host   `screen:ready`, `screen:message` { data }
 *
 *   host → screen    { type: 'init', modules, entry, paths, document, theme, busy }
 *                    { type: 'reply', id, ok, value | error }   { type: 'event', name, data }
 *   screen → host    { type: 'ready' }   { type: 'loaded', ok, error? }   { type: 'ctx', id, op, args }
 *                    { type: 'select', ids }   { type: 'error', error }   { type: 'key', name: 'undo' | 'redo' }
 *
 * `ctx.write` and `ctx.export` are `ctx` calls like `read`; the host decides whether to allow them.
 *
 * The wrapper relays whatever the screen posts and the screen runs skill code, so every message is
 * read here field by field. The host page ignores messages that do not come from the wrapper, so
 * the screen cannot speak to it directly.
 */

import { createSandboxedFrame, PROJECT_SANDBOX } from './index';
import type { ModulePlan } from '@/lib/skill-apps/modules';
import type { ScreenPage } from '@/lib/skill-apps/screen';

/** The policy of the wrapper and, inherited and repeated, of the screen. */
export function screenPolicy(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' blob: 'wasm-unsafe-eval'`,
    "style-src 'unsafe-inline' blob:",
    'img-src blob: data:',
    'font-src blob: data:',
    'media-src blob: data:',
    'connect-src blob: data:',
    'worker-src blob:',
    "frame-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ');
}

function wrapperHtml(nonce: string): string {
  return '<!doctype html><html><head><meta charset="utf-8">'
    + `<meta http-equiv="Content-Security-Policy" content="${screenPolicy(nonce)}">`
    + '<style>html,body{margin:0;height:100%;overflow:hidden;background:transparent}iframe{display:block;border:0;width:100%;height:100%}</style>'
    + `<script nonce="${nonce}">(function(){`
    + 'var p=window.parent,f=null;'
    + 'function up(m){p.postMessage(m,"*");}'
    + 'addEventListener("message",function(e){var d=e.data;if(!d)return;'
    + 'if(e.source===p){'
    + 'if(d.type==="screen:start"&&!f){f=document.createElement("iframe");f.setAttribute("sandbox","allow-scripts");'
    + 'f.setAttribute("title",String(d.title||""));f.srcdoc=String(d.html);document.body.appendChild(f);}'
    + 'else if(d.type==="screen:post"&&f&&f.contentWindow){f.contentWindow.postMessage(d.data,"*");}'
    + '}else if(f&&e.source===f.contentWindow){up({type:"screen:message",data:d});}'
    + '});'
    + 'up({type:"screen:ready"});'
    + '})();</script></head><body></body></html>';
}

/**
 * The screen's first script. It gives the page `ctx`, then loads the page's module from blob URLs
 * it makes itself, as the engine's worker does.
 */
const BOOTSTRAP = `(function () {
  "use strict";
  var host = window.parent;
  var next = 0;
  var waiting = new Map();
  var listeners = {};
  var urls = [];
  var paths = [];
  var state = { document: null, theme: "light", busy: false };
  function where(text) {
    var out = String(text);
    urls.forEach(function (u, i) { out = out.split(u).join(paths[i]); });
    return out;
  }
  function describe(e) {
    if (!e) return "failed";
    var message = e.message ? (e.name && e.name !== "Error" ? e.name + ": " : "") + e.message : String(e);
    var frame = typeof e.stack === "string" ? e.stack.split("\\n").find(function (l) { return l.indexOf("blob:") !== -1; }) : null;
    return where(frame ? message + " (" + frame.trim().replace(/^at\\s+/, "") + ")" : message).slice(0, 2000);
  }
  function report(e) { host.postMessage({ type: "error", error: describe(e) }, "*"); }
  function ask(op, args) {
    return new Promise(function (resolve, reject) {
      var id = ++next;
      waiting.set(id, { resolve: resolve, reject: reject });
      host.postMessage({ type: "ctx", id: id, op: op, args: args }, "*");
    });
  }
  function emit(name, data) {
    (listeners[name] || []).slice().forEach(function (fn) {
      try { var r = fn(data); if (r && typeof r.catch === "function") r.catch(report); } catch (e) { report(e); }
    });
  }
  var ctx = Object.freeze({
    get document() { return state.document; },
    get theme() { return state.theme; },
    get busy() { return state.busy; },
    read: function (path) { return ask("read", [String(path)]); },
    write: function (path, text, options) {
      var o = options || {};
      return ask("write", [String(path), String(text), { base: Number(o.base), label: o.label == null ? "" : String(o.label) }]);
    },
    export: function (options) {
      var o = options || {};
      return ask("export", [{ verb: String(o.verb || ""), target: o.target == null ? null : String(o.target), type: String(o.type || ""), name: String(o.name || ""), options: o.options && typeof o.options === "object" ? JSON.parse(JSON.stringify(o.options)) : {} }]);
    },
    list: function (glob) { return ask("list", [String(glob)]); },
    asset: function (path) { return ask("asset", [String(path)]); },
    progress: function () {},
    select: function (ids) {
      var list = (Array.isArray(ids) ? ids : ids == null ? [] : [ids]).map(String).slice(0, 200);
      host.postMessage({ type: "select", ids: list }, "*");
    },
    on: function (name, fn) {
      if (typeof fn !== "function") throw new TypeError("ctx.on(name, fn): fn is a function");
      (listeners[name] = listeners[name] || []).push(fn);
      return function () { listeners[name] = (listeners[name] || []).filter(function (f) { return f !== fn; }); };
    },
  });
  Object.defineProperty(window, "ctx", { value: ctx, writable: false, configurable: false });
  function setTheme(theme) {
    state.theme = theme === "dark" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", state.theme);
  }
  function setBusy(busy) {
    state.busy = !!busy;
    if (state.busy) document.documentElement.setAttribute("data-busy", "");
    else document.documentElement.removeAttribute("data-busy");
  }
  window.addEventListener("keydown", function (e) {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || (e.key !== "z" && e.key !== "Z" && e.key !== "y")) return;
    var t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    e.preventDefault();
    host.postMessage({ type: "key", name: e.key === "y" || e.shiftKey ? "redo" : "undo" }, "*");
  });
  window.addEventListener("message", function (event) {
    if (event.source !== host) return;
    var d = event.data;
    if (!d || typeof d !== "object") return;
    if (d.type === "reply") {
      var w = waiting.get(d.id);
      if (!w) return;
      waiting.delete(d.id);
      if (d.ok) w.resolve(d.value); else w.reject(new Error(d.error));
      return;
    }
    if (d.type === "event") {
      if (d.name === "document" && d.data) state.document = d.data.path;
      if (d.name === "theme" && d.data) setTheme(d.data.theme);
      if (d.name === "busy" && d.data) setBusy(d.data.busy);
      emit(d.name, d.data);
      return;
    }
    if (d.type === "init") {
      state.document = d.document;
      setTheme(d.theme);
      setBusy(d.busy);
      paths = d.paths;
      (async function () {
        for (var i = 0; i < d.modules.length; i++) {
          var source = d.modules[i].chunks.map(function (c) {
            return typeof c === "string" ? c : c.quoted ? JSON.stringify(urls[c.module]) : urls[c.module];
          }).join("");
          urls.push(URL.createObjectURL(new Blob([source], { type: "text/javascript" })));
        }
        await import(urls[d.entry]);
      })().then(
        function () { host.postMessage({ type: "loaded", ok: true }, "*"); },
        function (e) { host.postMessage({ type: "loaded", ok: false, error: describe(e) }, "*"); }
      );
    }
  });
  window.addEventListener("error", function (ev) { report(ev.error || ev.message); });
  window.addEventListener("unhandledrejection", function (ev) { report(ev.reason); });
  host.postMessage({ type: "ready" }, "*");
})();`;

/** The screen's document: the frame's policy and first script, then the skill's page. */
function screenHtml(page: ScreenPage, nonce: string): string {
  return `<!doctype html><html${page.htmlAttributes}><head><meta charset="utf-8">`
    + `<meta http-equiv="Content-Security-Policy" content="${screenPolicy(nonce)}">`
    + `<script nonce="${nonce}">${BOOTSTRAP}</script>`
    + `${page.head}</head><body${page.bodyAttributes}>${page.body}</body></html>`;
}

export type ScreenTheme = 'light' | 'dark';

export interface ScreenStart {
  page: ScreenPage;
  plan: ModulePlan;
  entry: number;
  /** The document the screen opens on. */
  document: string;
  theme: ScreenTheme;
  /** The frame's accessible name. */
  title: string;
  /** An agent run is working on the project: the screen hides its controls. */
  busy?: boolean;
}

export interface ScreenHandlers {
  /** Answers a `ctx` call the screen made. */
  onContext: (op: string, args: unknown[]) => Promise<unknown>;
  /** The page's script ran to its end, or failed with `error`. */
  onLoaded: (outcome: { ok: true } | { ok: false; error: string }) => void;
  /** The screen said what the person selected. */
  onSelect: (ids: string[]) => void;
  /** An error the page's code did not catch. */
  onError: (error: string) => void;
  /** Undo or redo pressed while the screen had the keyboard. */
  onKey?: (name: 'undo' | 'redo') => void;
}

function randomNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * One screen: the wrapper frame, put inside `container`, and the page in it. `send` gives the page
 * an event; `destroy` removes the frame and everything running in it.
 */
export class ScreenSandbox {
  private frame: HTMLIFrameElement | null;
  private nonce = randomNonce();
  private started = false;

  constructor(
    container: HTMLElement,
    private start: ScreenStart,
    private handlers: ScreenHandlers,
  ) {
    const frame = createSandboxedFrame(PROJECT_SANDBOX);
    frame.title = start.title;
    frame.style.cssText = 'display:block;border:0;width:100%;height:100%;';
    frame.srcdoc = wrapperHtml(this.nonce);
    this.frame = frame;
    window.addEventListener('message', this.onWindowMessage);
    container.appendChild(frame);
  }

  /** Gives the page an event: `ctx.on(name, fn)` there receives `data`. */
  send(name: 'changed' | 'document' | 'theme' | 'busy', data: Record<string, unknown>): void {
    // Kept for a page that has not asked for its first values yet: it starts on the latest.
    if (name === 'document' && typeof data.path === 'string') this.start = { ...this.start, document: data.path };
    if (name === 'theme' && (data.theme === 'light' || data.theme === 'dark')) this.start = { ...this.start, theme: data.theme };
    if (name === 'busy') this.start = { ...this.start, busy: data.busy === true };
    this.post({ type: 'event', name, data });
  }

  destroy(): void {
    window.removeEventListener('message', this.onWindowMessage);
    this.frame?.remove();
    this.frame = null;
  }

  private post(data: unknown): void {
    this.frame?.contentWindow?.postMessage({ type: 'screen:post', data }, '*');
  }

  private onWindowMessage = (event: MessageEvent) => {
    const frame = this.frame;
    if (!frame || event.source !== frame.contentWindow) return;
    const data = event.data as { type?: unknown; data?: unknown } | null;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'screen:ready') {
      if (this.started) return;
      this.started = true;
      frame.contentWindow?.postMessage({ type: 'screen:start', html: screenHtml(this.start.page, this.nonce), title: this.start.title }, '*');
    } else if (data.type === 'screen:message') {
      this.onScreenMessage(data.data);
    }
  };

  private onScreenMessage(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const m = raw as Record<string, unknown>;
    switch (m.type) {
      case 'ready': {
        const { plan, entry, document, theme, busy } = this.start;
        this.post({ type: 'init', modules: plan.modules.map((x) => ({ chunks: x.chunks })), entry, paths: plan.modules.map((x) => x.path), document, theme, busy: busy === true });
        return;
      }
      case 'loaded':
        this.handlers.onLoaded(m.ok === true ? { ok: true } : { ok: false, error: typeof m.error === 'string' ? m.error.slice(0, 2000) : 'the screen did not load' });
        return;
      case 'error':
        if (typeof m.error === 'string') this.handlers.onError(m.error.slice(0, 2000));
        return;
      case 'key':
        if (m.name === 'undo' || m.name === 'redo') this.handlers.onKey?.(m.name);
        return;
      case 'select':
        if (Array.isArray(m.ids)) this.handlers.onSelect(m.ids.filter((x): x is string => typeof x === 'string').slice(0, 200).map((x) => x.slice(0, 200)));
        return;
      case 'ctx': {
        const id = m.id;
        const op = m.op;
        if (typeof id !== 'number' || typeof op !== 'string' || !Array.isArray(m.args)) return;
        this.handlers.onContext(op, m.args).then(
          (value) => this.post({ type: 'reply', id, ok: true, value }),
          (err) => this.post({ type: 'reply', id, ok: false, error: err instanceof Error ? err.message : String(err) }),
        );
        return;
      }
    }
  }
}

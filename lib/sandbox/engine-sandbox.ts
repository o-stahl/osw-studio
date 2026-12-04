/**
 * Where a skill app's engine runs: a worker inside a hidden sandboxed frame, with no network.
 *
 * The frame holds only the launcher below. Its policy allows scripts and workers from blob URLs and
 * nothing else, so no request leaves it. The skill's code runs only in the worker, which cannot
 * navigate or open windows, the frame document's ways out. A classic worker imports the engine:
 * Chromium does not start a module worker from a blob in a sandboxed frame.
 * (Tested in Chromium, Firefox and WebKit: docs/superpowers/specs/2026-12-03-skill-apps-probes/.)
 *
 *   host → frame   `engine:start` { source }  once, then  `engine:post` { data }
 *   frame → host   `engine:ready`, `engine:message` { data }, `engine:error` { error }
 *
 *   host → worker  { type: 'load', modules, entry, paths }   { type: 'call', id, fn, verb?, args }
 *                  { type: 'ctx-reply', id, ok, value | error }
 *   worker → host  { type: 'ready' }   { type: 'loaded', ok, exports, verbs | error }
 *                  { type: 'result', id, ok, value | error }   { type: 'ctx', id, op, args }
 *                  { type: 'progress', id, text }
 *
 * The frame relays whatever the worker posts and the worker runs skill code, so every message is
 * read here field by field, and what the engine returns is checked again by the caller.
 */

import { createSandboxedFrame, PROJECT_SANDBOX } from './index';
import type { ModulePlan } from '@/lib/skill-apps/modules';

/** The frame's policy: scripts by nonce or from blobs, workers from blobs, WebAssembly; nothing else. */
function policy(nonce: string): string {
  return `default-src 'none'; script-src 'nonce-${nonce}' blob: 'wasm-unsafe-eval'; worker-src blob:`;
}

function frameHtml(nonce: string): string {
  return '<!doctype html><html><head><meta charset="utf-8">'
    + `<meta http-equiv="Content-Security-Policy" content="${policy(nonce)}">`
    + `<script nonce="${nonce}">(function(){`
    + 'var p=window.parent,w=null;'
    + 'function up(m){p.postMessage(m,"*");}'
    + 'addEventListener("message",function(e){var d=e.data;if(e.source!==p||!d)return;'
    + 'if(d.type==="engine:start"&&!w){'
    + 'try{w=new Worker(URL.createObjectURL(new Blob([String(d.source)],{type:"text/javascript"})));}'
    + 'catch(err){up({type:"engine:error",error:String(err&&err.message||err)});return;}'
    + 'w.onmessage=function(m){up({type:"engine:message",data:m.data});};'
    + 'w.onerror=function(ev){up({type:"engine:error",error:String(ev.message||"the worker failed")});};'
    + '}else if(d.type==="engine:post"&&w){w.postMessage(d.data);}'
    + '});'
    + 'up({type:"engine:ready"});'
    + '})();</script></head><body></body></html>';
}

/**
 * The worker. It loads the engine from blob URLs it makes itself, answers calls one at a time, and
 * gives the engine `ctx`, whose calls go to the host and come back as `ctx-reply`.
 */
const LAUNCHER_SOURCE = `"use strict";
let engine = null;
let paths = [];
let urls = [];
let nextCtx = 0;
let current = 0;
const waiting = new Map();
const where = (text) => {
  let out = String(text);
  urls.forEach((u, i) => { out = out.split(u).join(paths[i]); });
  return out;
};
const describe = (e) => {
  if (!e) return 'failed';
  const message = e.message ? (e.name && e.name !== 'Error' ? e.name + ': ' : '') + e.message : String(e);
  const frame = typeof e.stack === 'string' ? e.stack.split('\\n').find((l) => l.includes('blob:')) : null;
  return where(frame ? message + ' (' + frame.trim().replace(/^at\\s+/, '') + ')' : message);
};
const ask = (op, args) => new Promise((resolve, reject) => {
  const id = ++nextCtx;
  waiting.set(id, { resolve, reject });
  postMessage({ type: 'ctx', id, op, args });
});
const ctx = Object.freeze({
  read: (path) => ask('read', [String(path)]),
  list: (glob) => ask('list', [String(glob)]),
  asset: (path) => ask('asset', [String(path)]),
  progress: (text) => { postMessage({ type: 'progress', id: current, text: String(text).slice(0, 200) }); },
});
const send = (message) => {
  try { postMessage(message); }
  catch (e) { postMessage({ type: message.type, id: message.id, ok: false, error: 'returned something that cannot be sent back: ' + describe(e) }); }
};
self.onmessage = async (event) => {
  const d = event.data;
  if (!d || typeof d !== 'object') return;
  if (d.type === 'ctx-reply') {
    const w = waiting.get(d.id);
    if (!w) return;
    waiting.delete(d.id);
    if (d.ok) w.resolve(d.value); else w.reject(new Error(d.error));
    return;
  }
  if (d.type === 'load') {
    try {
      paths = d.paths;
      for (const m of d.modules) {
        const source = m.chunks.map((c) => typeof c === 'string' ? c : c.quoted ? JSON.stringify(urls[c.module]) : urls[c.module]).join('');
        urls.push(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
      }
      engine = await import(urls[d.entry]);
      const verbs = engine.verbs && typeof engine.verbs === 'object' ? Object.keys(engine.verbs).filter((k) => typeof engine.verbs[k] === 'function') : [];
      postMessage({ type: 'loaded', ok: true, exports: Object.keys(engine), verbs });
    } catch (e) {
      postMessage({ type: 'loaded', ok: false, error: describe(e) });
    }
    return;
  }
  if (d.type === 'call') {
    current = d.id;
    try {
      if (!engine) throw new Error('the engine is not loaded');
      const fn = d.fn === 'verb' ? (engine.verbs && engine.verbs[d.verb]) : engine[d.fn];
      if (typeof fn !== 'function') throw new Error(d.fn === 'verb' ? 'the engine has no verb "' + d.verb + '"' : 'the engine exports no ' + d.fn + '()');
      const args = d.fn === 'validate' ? d.args : [...d.args, ctx];
      const value = await fn.apply(d.fn === 'verb' ? engine.verbs : engine, args);
      send({ type: 'result', id: d.id, ok: true, value });
    } catch (e) {
      postMessage({ type: 'result', id: d.id, ok: false, error: describe(e) });
    }
  }
};
postMessage({ type: 'ready' });
`;

export type ContextHandler = (op: string, args: unknown[]) => Promise<unknown>;

export type LoadOutcome = { ok: true; exports: string[]; verbs: string[] } | { ok: false; error: string };
export type CallOutcome = { ok: true; value: unknown } | { ok: false; error: string; stopped?: boolean };

export type EngineFunction = 'validate' | 'check' | 'verb';

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function randomNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * One engine: a frame and its worker. `load` once, then `call` one at a time. `terminate` removes
 * the frame, which ends the worker and anything it was doing.
 */
export class EngineSandbox {
  private frame: HTMLIFrameElement | null;
  private ready: Promise<boolean>;
  private settleReady!: (ok: boolean) => void;
  private loaded: ((outcome: LoadOutcome) => void) | null = null;
  private calls = new Map<number, (outcome: CallOutcome) => void>();
  private nextCall = 0;
  private failure: string | null = null;

  constructor(
    private onContext: ContextHandler,
    private onProgress?: (text: string) => void,
  ) {
    this.ready = new Promise((resolve) => { this.settleReady = resolve; });
    const frame = createSandboxedFrame(PROJECT_SANDBOX);
    frame.style.display = 'none';
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.srcdoc = frameHtml(randomNonce());
    this.frame = frame;
    window.addEventListener('message', this.onWindowMessage);
    document.body.appendChild(frame);
  }

  get alive(): boolean {
    return this.frame !== null && this.failure === null;
  }

  async load(plan: ModulePlan, timeoutMs: number): Promise<LoadOutcome> {
    const started = await this.within(this.ready, timeoutMs);
    if (started !== true) return { ok: false, error: this.failure ?? `the engine did not start within ${timeoutMs / 1000} s` };
    const outcome = new Promise<LoadOutcome>((resolve) => { this.loaded = resolve; });
    this.post({ type: 'load', modules: plan.modules.map((m) => ({ chunks: m.chunks })), entry: plan.entry, paths: plan.modules.map((m) => m.path) });
    const result = await this.within(outcome, timeoutMs);
    if (result === undefined) {
      this.terminate();
      return { ok: false, error: `the engine did not load within ${timeoutMs / 1000} s` };
    }
    return result;
  }

  async call(fn: EngineFunction, args: unknown[], timeoutMs: number, verb?: string): Promise<CallOutcome> {
    if (!this.alive) return { ok: false, error: this.failure ?? 'the engine was stopped' };
    const id = ++this.nextCall;
    const outcome = new Promise<CallOutcome>((resolve) => { this.calls.set(id, resolve); });
    this.post({ type: 'call', id, fn, ...(verb ? { verb } : {}), args });
    const result = await this.within(outcome, timeoutMs);
    if (result === undefined) {
      this.calls.delete(id);
      this.terminate();
      return { ok: false, error: `stopped after ${Math.round(timeoutMs / 1000)} s`, stopped: true };
    }
    return result;
  }

  terminate(): void {
    window.removeEventListener('message', this.onWindowMessage);
    this.frame?.remove();
    this.frame = null;
    this.fail(this.failure ?? 'the engine was stopped');
  }

  private within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(undefined), ms);
      promise.then((value) => { clearTimeout(timer); resolve(value); });
    });
  }

  private post(data: unknown): void {
    this.frame?.contentWindow?.postMessage({ type: 'engine:post', data }, '*');
  }

  private fail(error: string): void {
    this.failure ??= error;
    this.settleReady(false);
    this.loaded?.({ ok: false, error });
    this.loaded = null;
    for (const resolve of this.calls.values()) resolve({ ok: false, error });
    this.calls.clear();
  }

  private onWindowMessage = (event: MessageEvent) => {
    const frame = this.frame;
    if (!frame || event.source !== frame.contentWindow) return;
    const data = event.data as { type?: unknown; data?: unknown; error?: unknown } | null;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'engine:ready') {
      frame.contentWindow?.postMessage({ type: 'engine:start', source: LAUNCHER_SOURCE }, '*');
    } else if (data.type === 'engine:error') {
      // An error nothing in the engine caught: the worker may still be running, so it goes.
      this.fail(typeof data.error === 'string' ? `the engine failed: ${data.error}` : 'the engine failed');
      this.terminate();
    } else if (data.type === 'engine:message') {
      this.onWorkerMessage(data.data);
    }
  };

  private onWorkerMessage(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const m = raw as Record<string, unknown>;
    switch (m.type) {
      case 'ready':
        this.settleReady(true);
        return;
      case 'loaded': {
        const resolve = this.loaded;
        this.loaded = null;
        if (!resolve) return;
        resolve(m.ok === true
          ? { ok: true, exports: strings(m.exports), verbs: strings(m.verbs) }
          : { ok: false, error: typeof m.error === 'string' ? m.error.slice(0, 2000) : 'the engine did not load' });
        return;
      }
      case 'result': {
        const id = typeof m.id === 'number' ? m.id : -1;
        const resolve = this.calls.get(id);
        if (!resolve) return;
        this.calls.delete(id);
        resolve(m.ok === true ? { ok: true, value: m.value } : { ok: false, error: typeof m.error === 'string' ? m.error.slice(0, 2000) : 'failed' });
        return;
      }
      case 'progress':
        if (typeof m.text === 'string') this.onProgress?.(m.text.slice(0, 200));
        return;
      case 'ctx': {
        const id = m.id;
        const op = m.op;
        if (typeof id !== 'number' || typeof op !== 'string' || !Array.isArray(m.args)) return;
        this.onContext(op, m.args).then(
          (value) => this.post({ type: 'ctx-reply', id, ok: true, value }),
          (err) => this.post({ type: 'ctx-reply', id, ok: false, error: err instanceof Error ? err.message : String(err) }),
        );
        return;
      }
    }
  }
}

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { CallOutcome, ContextHandler } from '@/lib/sandbox/engine-sandbox';
import { memoryVfs } from './fixtures';

/**
 * The tab's engines, held by project and skill folder: calls to one engine wait their turn, a
 * changed file of the skill starts a fresh engine, an engine that stopped is let go, and what a call
 * read through `ctx` comes back with its outcome. The sandbox is a stand-in that records what it
 * was asked; the frame itself is covered in `lib/sandbox/__tests__/engine-sandbox.test.ts`.
 */

const { FakeSandbox } = vi.hoisted(() => {
  class FakeSandbox {
    static made: FakeSandbox[] = [];
    alive = true;
    terminated = 0;
    pending: Array<{ fn: string; args: unknown[]; answer: (o: CallOutcome) => void }> = [];
    constructor(public onContext: ContextHandler) { FakeSandbox.made.push(this); }
    async load() { return { ok: true as const, exports: ['check'], verbs: [] }; }
    call(fn: string, args: unknown[]): Promise<CallOutcome> {
      return new Promise((answer) => { this.pending.push({ fn, args, answer }); });
    }
    terminate() { this.alive = false; this.terminated++; }
  }
  return { FakeSandbox };
});

vi.mock('@/lib/sandbox/engine-sandbox', () => ({ EngineSandbox: FakeSandbox }));

import { callEngine, stopEngines } from '../engine-host';
import type { ProjectApp } from '../registry';

const APP = { folder: '/.skills/demo/', manifest: { engine: 'engine.js', imports: {} }, description: '' } as unknown as ProjectApp;
const CALL = { fn: 'check' as const, args: [], limitMs: 60_000 };

function project() {
  return memoryVfs({
    '/.skills/demo/app.json': '{}',
    '/.skills/demo/engine.js': 'export function check() { return []; }',
    '/doc.txt': 'hello',
  });
}

/** Waits until the engines together have `n` calls running, then a little longer to see no more come. */
async function running(n: number) {
  await vi.waitFor(() => expect(FakeSandbox.made.flatMap((s) => s.pending)).toHaveLength(n));
  await new Promise((r) => setTimeout(r, 20));
  expect(FakeSandbox.made.flatMap((s) => s.pending)).toHaveLength(n);
}

afterEach(() => {
  stopEngines();
  FakeSandbox.made = [];
});

describe('callEngine', () => {
  it('runs two calls to one engine one after the other', async () => {
    const vfs = project();
    const first = callEngine(vfs, 'p1', APP, { ...CALL, args: [1] });
    const second = callEngine(vfs, 'p1', APP, { ...CALL, args: [2] });
    await running(1);
    const [engine] = FakeSandbox.made;
    engine.pending[0].answer({ ok: true, value: 'one' });
    expect(await first).toEqual({ ok: true, value: 'one', reads: [] });
    await running(2);
    expect(FakeSandbox.made).toHaveLength(1);
    expect(engine.pending[1].args).toEqual([2]);
    engine.pending[1].answer({ ok: true, value: 'two' });
    expect(await second).toEqual({ ok: true, value: 'two', reads: [] });
  });

  it('keeps the engine between calls, and starts a new one when a file of the skill changed', async () => {
    const vfs = project();
    let calls = 0;
    const call = async () => {
      const outcome = callEngine(vfs, 'p1', APP, CALL);
      await running(++calls);
      FakeSandbox.made.at(-1)!.pending.at(-1)!.answer({ ok: true, value: null });
      return outcome;
    };
    await call();
    await call();
    expect(FakeSandbox.made).toHaveLength(1);
    await vfs.updateFile('p1', '/.skills/demo/engine.js', 'export function check() { return [1]; }');
    await call();
    expect(FakeSandbox.made).toHaveLength(2);
    expect(FakeSandbox.made[0].terminated).toBe(1);
    expect(FakeSandbox.made[1].alive).toBe(true);
  });

  it('reports the project files the call read through ctx', async () => {
    const vfs = project();
    const outcome = callEngine(vfs, 'p1', APP, CALL);
    await running(1);
    const [engine] = FakeSandbox.made;
    expect(await engine.onContext('read', ['/doc.txt'])).toMatchObject({ path: '/doc.txt', text: 'hello' });
    engine.pending[0].answer({ ok: true, value: null });
    expect(await outcome).toEqual({ ok: true, value: null, reads: ['/doc.txt'] });
  });

  it('lets go of an engine that stopped during a call, and starts a new one for the next', async () => {
    const vfs = project();
    const outcome = callEngine(vfs, 'p1', APP, CALL);
    await running(1);
    const [engine] = FakeSandbox.made;
    engine.alive = false;
    engine.pending[0].answer({ ok: false, error: 'stopped after 60 s', stopped: true });
    expect(await outcome).toEqual({ ok: false, error: 'stopped after 60 s', stopped: true, reads: [] });
    expect(engine.terminated).toBe(1);
    const next = callEngine(vfs, 'p1', APP, CALL);
    await running(2);
    expect(FakeSandbox.made).toHaveLength(2);
    FakeSandbox.made[1].pending[0].answer({ ok: true, value: 'fresh' });
    expect(await next).toEqual({ ok: true, value: 'fresh', reads: [] });
  });
});

describe('stopEngines', () => {
  it('stops the engines of one project and leaves another project\'s running', async () => {
    const vfs = project();
    for (const [i, id] of ['p1', 'p2'].entries()) {
      const outcome = callEngine(vfs, id, APP, CALL);
      await running(i + 1);
      FakeSandbox.made[i].pending[0].answer({ ok: true, value: null });
      await outcome;
    }
    const [p1, p2] = FakeSandbox.made;
    stopEngines('p1');
    expect(p1.terminated).toBe(1);
    expect(p2.terminated).toBe(0);
  });
});

// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { EngineSandbox } from '../engine-sandbox';

/**
 * An engine's frame and the messages between it and the host. A browser is needed to run the
 * worker (the end-to-end rig does that); here the host's side is held to its protocol: it starts
 * the worker when the frame is ready, answers each call with its own result, reads only messages
 * from its own frame, and removes the frame when a call runs past its limit or the engine fails.
 */

function open() {
  const sandbox = new EngineSandbox(vi.fn(async () => null));
  const frame = document.querySelector('iframe')!;
  const win = frame.contentWindow!;
  const posted: Array<Record<string, unknown>> = [];
  vi.spyOn(win, 'postMessage').mockImplementation(((m: Record<string, unknown>) => { posted.push(m); }) as never);
  const from = (source: unknown, data: unknown) => window.dispatchEvent(new MessageEvent('message', { data, source: source as Window }));
  const frameSays = (data: unknown) => from(win, data);
  const workerSays = (data: unknown) => frameSays({ type: 'engine:message', data });
  /** The calls posted on to the worker, through the frame. */
  const calls = () => posted.filter((m) => m.type === 'engine:post').map((m) => m.data as Record<string, unknown>).filter((d) => d.type === 'call');
  return { sandbox, frame, posted, from, frameSays, workerSays, calls };
}

afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

describe('an engine\'s frame', () => {
  it('starts the worker when the frame says it is ready', () => {
    const { frameSays, posted } = open();
    frameSays({ type: 'engine:ready' });
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ type: 'engine:start', source: expect.stringContaining('self.onmessage') });
  });

  it('reads nothing that does not come from its own frame', async () => {
    const { sandbox, from, posted, calls, workerSays } = open();
    const other = document.createElement('iframe');
    document.body.appendChild(other);
    const pending = sandbox.call('check', [], 5_000);
    const [{ id }] = calls();
    from(other.contentWindow, { type: 'engine:ready' });
    from(window, { type: 'engine:message', data: { type: 'result', id, ok: true, value: 'forged' } });
    from(null, { type: 'engine:error', error: 'forged' });
    expect(posted.filter((m) => m.type === 'engine:start')).toEqual([]);
    expect(sandbox.alive).toBe(true);
    workerSays({ type: 'result', id, ok: true, value: 'real' });
    expect(await pending).toEqual({ ok: true, value: 'real' });
  });

  it('answers each call with the result that carries its id', async () => {
    const { sandbox, calls, workerSays } = open();
    const first = sandbox.call('check', [{ path: '/a' }], 5_000);
    const second = sandbox.call('verb', [1], 5_000, 'scale');
    const [a, b] = calls();
    expect(a).toEqual({ type: 'call', id: a.id, fn: 'check', args: [{ path: '/a' }] });
    expect(b).toEqual({ type: 'call', id: b.id, fn: 'verb', verb: 'scale', args: [1] });
    workerSays({ type: 'result', id: b.id, ok: false, error: 'no such part' });
    workerSays({ type: 'result', id: a.id, ok: true, value: { findings: [] } });
    expect(await first).toEqual({ ok: true, value: { findings: [] } });
    expect(await second).toEqual({ ok: false, error: 'no such part' });
  });

  it('stops a call past its limit and removes the frame', async () => {
    const { sandbox, frame } = open();
    expect(await sandbox.call('check', [], 20)).toEqual({ ok: false, error: 'stopped after 0 s', stopped: true });
    expect(frame.isConnected).toBe(false);
    expect(sandbox.alive).toBe(false);
    expect(await sandbox.call('check', [], 5_000)).toEqual({ ok: false, error: 'the engine was stopped' });
  });

  it('fails its pending calls when the engine fails, removes the frame and stops listening', async () => {
    const { sandbox, frame, frameSays, posted } = open();
    const pending = sandbox.call('check', [], 5_000);
    frameSays({ type: 'engine:error', error: 'x is not defined' });
    expect(await pending).toEqual({ ok: false, error: 'the engine failed: x is not defined' });
    expect(sandbox.alive).toBe(false);
    expect(frame.isConnected).toBe(false);
    const before = posted.length;
    frameSays({ type: 'engine:ready' });
    expect(posted.length).toBe(before);
    expect(await sandbox.call('check', [], 5_000)).toEqual({ ok: false, error: 'the engine failed: x is not defined' });
  });
});

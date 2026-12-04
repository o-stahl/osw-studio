import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('server-only', () => ({}));
import { eventBus } from '../singleton';
import { requestEngineCall, claimEngineCall, engineCallProgress, settleEngineCall, sanitizeEngineOutcome } from '../engine-requests';
import { decodeBytes, encodeBytes, untilUnavailable } from '@/lib/skill-apps/engines';

/**
 * Skill app engine calls asked of the account's open tabs: the first tab to claim one runs it, its
 * progress lines come back while it works, and its outcome comes back with the bytes in it.
 */

const JOB = { projectId: 'p1', folder: '/.skills/modeller/', fn: 'check' as const, args: [{ path: '/a.scene.json', text: '{}' }], limitMs: 60_000 };
type Listener = (e: { id: number; event: string; data: Record<string, unknown> }) => void;
const listeners: { user: string; fn: Listener }[] = [];

function tab(user: string, on: (e: { event: string; data: Record<string, unknown> }) => void) {
  const fn: Listener = (e) => on(e);
  eventBus.addListener(user, fn);
  listeners.push({ user, fn });
}

afterEach(() => {
  for (const { user, fn } of listeners.splice(0)) eventBus.removeListener(user, fn);
  vi.useRealTimers();
});

describe('requestEngineCall', () => {
  it('says so at once when no tab is open, marked as not run', async () => {
    expect(await requestEngineCall('nobody', JOB)).toEqual({ ok: false, error: expect.stringContaining('no OSW Studio tab is open for this account'), reads: [], unavailable: true });
  });

  it('takes the outcome of the one tab of the account that claimed it, and its progress meanwhile', async () => {
    const claims: boolean[] = [];
    const lines: string[] = [];
    tab('u1', (e) => {
      if (e.event !== 'engine_requested') return;
      const id = e.data.requestId as string;
      expect(engineCallProgress(id, 'u1', 'before the claim')).toBe(false);
      claims.push(claimEngineCall(id, 'u2'));
      claims.push(claimEngineCall(id, 'u1'), claimEngineCall(id, 'u1'));
      expect(engineCallProgress(id, 'u2', 'not yours')).toBe(false);
      expect(engineCallProgress(id, 'u1', 'x'.repeat(900))).toBe(true);
      expect(settleEngineCall(id, 'u2', { ok: true, value: 'not yours', reads: [] })).toBe(false);
      settleEngineCall(id, 'u1', { ok: true, value: { findings: [] }, reads: ['/b.txt'] });
    });
    expect(await requestEngineCall('u1', JOB, (line) => lines.push(line))).toEqual({ ok: true, value: { findings: [] }, reads: ['/b.txt'] });
    expect(claims).toEqual([false, true, false]);
    expect(lines).toEqual(['x'.repeat(500)]);
  });

  it('gives up when no tab claims it: none has the project', async () => {
    vi.useFakeTimers();
    tab('u3', () => {});
    const pending = requestEngineCall('u3', JOB);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await pending).toEqual({ ok: false, error: expect.stringContaining('no open OSW Studio tab has this project'), reads: [], unavailable: true });
  });

  it("gives up on a claimed call past its own limit and the tab's time to start it", async () => {
    vi.useFakeTimers();
    tab('u4', (e) => { if (e.event === 'engine_requested') claimEngineCall(e.data.requestId as string, 'u4'); });
    let settled = false;
    const pending = requestEngineCall('u4', JOB).then((o) => { settled = true; return o; });
    await vi.advanceTimersByTimeAsync(60_000 + 44_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pending).toEqual({ ok: false, error: 'the OSW Studio tab running it did not answer within 105 s', reads: [], unavailable: true });
  });

  it('caps the limit it sends at the most app.json may ask for', async () => {
    let sent: unknown;
    tab('u5', (e) => {
      if (e.event !== 'engine_requested') return;
      sent = (e.data.job as { limitMs: number }).limitMs;
      claimEngineCall(e.data.requestId as string, 'u5');
      settleEngineCall(e.data.requestId as string, 'u5', { ok: true, value: null, reads: [] });
    });
    await requestEngineCall('u5', { ...JOB, limitMs: 3_600_000 });
    expect(sent).toBe(600_000);
  });
});

describe('sanitizeEngineOutcome', () => {
  it('decodes the bytes in a value and keeps project paths among the reads', () => {
    const image = new Uint8Array([0, 1, 254, 255]);
    const sent = JSON.parse(JSON.stringify({ ok: true, value: encodeBytes({ image, type: 'image/png' }), reads: ['/a.txt', 'relative', 7] }));
    expect(sanitizeEngineOutcome(sent)).toEqual({ ok: true, value: { image, type: 'image/png' }, reads: ['/a.txt'] });
  });

  it('keeps a failure and whether the engine was stopped, and drops anything else it claims', () => {
    expect(sanitizeEngineOutcome({ ok: false, error: 'stopped after 60 s', stopped: true, unavailable: true, reads: [] }))
      .toEqual({ ok: false, error: 'stopped after 60 s', stopped: true, reads: [] });
    expect(sanitizeEngineOutcome(null)).toEqual({ ok: false, error: 'the tab could not run the engine', reads: [] });
  });
});

describe('bytes in an engine reply', () => {
  it('round-trip as base64, from any view of a buffer', () => {
    const buffer = new Uint8Array([9, 8, 7, 6, 5]).buffer;
    const value = { file: { bytes: new Uint8Array(buffer, 1, 3), type: 'model/stl' }, raw: buffer, lines: ['a'], n: 2 };
    const travelled = decodeBytes(JSON.parse(JSON.stringify(encodeBytes(value))));
    expect(travelled).toEqual({ file: { bytes: new Uint8Array([8, 7, 6]), type: 'model/stl' }, raw: new Uint8Array([9, 8, 7, 6, 5]), lines: ['a'], n: 2 });
  });

  it('are not made from a string that is not base64', () => {
    expect(decodeBytes({ $bytes: 'not base64!' })).toBeNull();
    expect(decodeBytes({ $bytes: 'AA==', other: 1 })).toEqual({ $bytes: 'AA==', other: 1 });
  });
});

describe('untilUnavailable', () => {
  it('stops asking once there was no tab, and keeps asking after an ordinary failure', async () => {
    const outcomes = [
      { ok: false as const, error: 'the engine threw', reads: [] },
      { ok: false as const, error: 'no tab', reads: [], unavailable: true },
      { ok: true as const, value: 1, reads: [] },
    ];
    let asked = 0;
    const run = untilUnavailable(async () => outcomes[asked++]);
    const call = { fn: 'validate' as const, args: [], limitMs: 1 };
    const app = {} as never;
    expect((await run(app, call)).ok).toBe(false);
    expect(await run(app, call)).toMatchObject({ error: 'no tab' });
    expect(await run(app, call)).toMatchObject({ error: 'no tab' });
    expect(asked).toBe(2);
  });
});

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { NextRequest } from 'next/server';

/**
 * The route a browser tab uses for a skill app's engine call the server asked of it: claim the
 * call, pass on its progress, hand back its outcome. Each step acts only for the account the call
 * was made for, as the session says, whatever the body claims.
 */

vi.mock('server-only', () => ({}));
let session: { userId: string } | null = null;
vi.mock('@/lib/auth/session', () => ({ getSession: async () => session }));

import { eventBus } from '@/lib/server-generate/singleton';
import { requestEngineCall } from '@/lib/server-generate/engine-requests';
import type { EngineOutcome } from '@/lib/skill-apps/engine-host';
import { POST } from '../route';

const JOB = { projectId: 'p1', folder: '/.skills/modeller/', fn: 'check' as const, args: [], limitMs: 60_000 };

function req(body: unknown, broken = false): NextRequest {
  return { json: async () => { if (broken) throw new SyntaxError('bad json'); return body; } } as unknown as NextRequest;
}

async function post(user: string | null, body: unknown) {
  session = user ? { userId: user } : null;
  const res = await POST(req(body));
  return { status: res.status, body: await res.json() };
}

const listeners: Array<(e: { event: string; data: Record<string, unknown> }) => void> = [];
afterEach(() => {
  for (const fn of listeners.splice(0)) eventBus.removeListener('u1', fn as never);
  session = null;
});

/** A call made for u1, with an open tab of u1's that hears it; resolves to its id and outcome. */
async function pendingCall(): Promise<{ id: string; outcome: Promise<EngineOutcome>; progress: string[] }> {
  let found!: (id: string) => void;
  const asked = new Promise<string>((resolve) => { found = resolve; });
  const fn = (e: { event: string; data: Record<string, unknown> }) => { if (e.event === 'engine_requested') found(e.data.requestId as string); };
  eventBus.addListener('u1', fn as never);
  listeners.push(fn);
  const progress: string[] = [];
  const outcome = requestEngineCall('u1', JOB, (line) => progress.push(line));
  return { id: await asked, outcome, progress };
}

describe('/api/server-generate/engine-call', () => {
  it('answers 401 without a session', async () => {
    const { id } = await pendingCall();
    expect((await post(null, { requestId: id, claim: true })).status).toBe(401);
    expect((await post('u1', { requestId: id, claim: true })).body).toEqual({ granted: true });
  });

  it('answers 400 without a requestId, or for broken JSON', async () => {
    expect((await post('u1', { claim: true })).status).toBe(400);
    expect((await post('u1', { requestId: '', claim: true })).status).toBe(400);
    session = { userId: 'u1' };
    expect((await POST(req(null, true))).status).toBe(400);
  });

  it('lets the owner claim the call, pass on progress and settle it', async () => {
    const { id, outcome, progress } = await pendingCall();
    expect(await post('u1', { requestId: id, claim: true })).toEqual({ status: 200, body: { granted: true } });
    expect(await post('u1', { requestId: id, claim: true })).toEqual({ status: 200, body: { granted: false } });
    expect(await post('u1', { requestId: id, progress: 'half way' })).toEqual({ status: 200, body: { ok: true } });
    expect(await post('u1', { requestId: id, outcome: { ok: true, value: { findings: [] }, reads: ['/a.txt'] } })).toEqual({ status: 200, body: { ok: true } });
    expect(await outcome).toEqual({ ok: true, value: { findings: [] }, reads: ['/a.txt'] });
    expect(progress).toEqual(['half way']);
  });

  it('refuses another account its claim, progress and outcome, even when the body names the owner', async () => {
    const { id, outcome, progress } = await pendingCall();
    expect(await post('u2', { requestId: id, claim: true, userId: 'u1' })).toEqual({ status: 200, body: { granted: false } });
    expect((await post('u1', { requestId: id, claim: true })).body).toEqual({ granted: true });
    expect((await post('u2', { requestId: id, progress: 'forged', userId: 'u1' })).status).toBe(404);
    expect((await post('u2', { requestId: id, outcome: { ok: true, value: 'forged', reads: [] }, userId: 'u1' })).status).toBe(404);
    expect(progress).toEqual([]);
    await post('u1', { requestId: id, outcome: { ok: true, value: 'real', reads: [] } });
    expect(await outcome).toEqual({ ok: true, value: 'real', reads: [] });
  });

  it('answers 404 for a request nobody made', async () => {
    expect((await post('u1', { requestId: 'nope', outcome: { ok: true, value: 1 } })).status).toBe(404);
    expect((await post('u1', { requestId: 'nope', claim: true })).body).toEqual({ granted: false });
  });
});

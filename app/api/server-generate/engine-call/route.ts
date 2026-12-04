import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { claimEngineCall, engineCallProgress, sanitizeEngineOutcome, settleEngineCall } from '@/lib/server-generate/engine-requests';

/**
 * A tab running a skill app's engine call for the server (`lib/server-generate/engine-requests.ts`).
 * One route for the three steps: `{ requestId, claim: true }` asks to be the tab that runs it,
 * `{ requestId, progress }` passes on a line the engine reported, `{ requestId, outcome }` answers.
 */
export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) ?? {};
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  const { requestId } = body;
  if (typeof requestId !== 'string' || !requestId) return NextResponse.json({ error: 'requestId is required' }, { status: 400 });

  if (body.claim === true) return NextResponse.json({ granted: claimEngineCall(requestId, session.userId) });
  const answered = typeof body.progress === 'string'
    ? engineCallProgress(requestId, session.userId, body.progress)
    : 'outcome' in body && settleEngineCall(requestId, session.userId, sanitizeEngineOutcome(body.outcome));
  if (!answered) return NextResponse.json({ error: 'Unknown or expired request' }, { status: 404 });
  return NextResponse.json({ ok: true });
}

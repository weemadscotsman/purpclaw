import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * POST /api/steer — the one steering door.
 *
 * Takes a chat/request message and decides where it goes: chat (answer inline),
 * agent, swarm, research, or a work job. For work it opens a kernel job (which
 * auto-chains queued→…→finished) and returns its id, so a chat surface can
 * activate a skill / agent / swarm / job from one call and then poll
 * GET /api/kernel/jobs/[id] for the full chain.
 *
 * Body: { message, sessionId?, mode?, execute? }
 *   execute:false → classify + log the routing only, don't open a job (preview)
 * Returns: { ok, route, area, delegated, jobId?, confidence, reason, agent? }
 */
function steering() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('../../../../../lib/steering-router');
}

export async function GET() {
  return NextResponse.json(
    { ok: false, error: 'method_not_allowed', hint: 'POST { message, sessionId?, mode?, execute? }' },
    { status: 405, headers: { Allow: 'POST' } }
  );
}

export async function POST(req: NextRequest) {
  let body: { message?: string; prompt?: string; sessionId?: string; mode?: string; execute?: boolean };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: 'invalid_json' }, { status: 400 });
  }

  const message = String(body?.message ?? body?.prompt ?? '').trim();
  if (!message) {
    return NextResponse.json({ ok: false, error: 'empty_message' }, { status: 400 });
  }

  try {
    const decision = steering().steer(message, {
      sessionId: body?.sessionId,
      mode: body?.mode,
      source: 'app-api/steer',
      // Default to preview (no job opened) unless the caller opts into execution,
      // so a stray POST can't kick off real work.
      execute: body?.execute === true,
    });
    return NextResponse.json({ ok: true, ...decision });
  } catch (error: unknown) {
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      { status: 500 }
    );
  }
}

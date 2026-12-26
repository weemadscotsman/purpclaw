import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * /api/stack — the source-of-truth index.
 *
 * GET                       → the sources-of-truth map + self-audit (is every
 *                             concern owned by exactly one live module?)
 * POST { concern, ...ctx }  → ask the backend to DECIDE the best course for a
 *                             concern (steering | agent | model | skill), from
 *                             real state — no hardcoding, no guessing.
 *
 * This is how any surface asks "what's the best X for this job" instead of
 * baking in its own answer.
 */
function stack() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('../../../../../lib/stack-truth');
}

export async function GET() {
  try {
    const s = stack();
    return NextResponse.json({ ok: true, sources: s.SOURCES, audit: s.audit() });
  } catch (error: unknown) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  let body: { concern?: string; message?: string; task?: string; skill?: string; name?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: 'invalid_json' }, { status: 400 });
  }
  const concern = String(body?.concern || '').trim();
  if (!concern) {
    return NextResponse.json({ ok: false, error: 'concern_required', hint: 'steering | agent | model | skill' }, { status: 400 });
  }
  try {
    const decision = stack().decide(concern, body);
    return NextResponse.json({ ok: true, concern, decision });
  } catch (error: unknown) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

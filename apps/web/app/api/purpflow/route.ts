import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * /api/purpflow — controlled recursion with receipts.
 *
 * POST { mode, objective, ...opts } → runs a loop (goal|plan|validate|execute|
 *   review|repair|prove) and returns the loop object with receipts, status, and
 *   stop reason. PURPFlow never says "done" without a receipt that proves it.
 * GET ?id=<loopId> → inspect a prior loop.
 */
function purpflow() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('../../../../../lib/purpflow');
}

export async function GET(req: NextRequest) {
  const id = req.nextUrl.searchParams.get('id');
  const pf = purpflow();
  if (!id) return NextResponse.json({ ok: true, modes: pf.MODES, stop_conditions: pf.STOP_CONDITIONS });
  const loop = pf.load(id);
  if (!loop) return NextResponse.json({ ok: false, error: 'loop_not_found' }, { status: 404 });
  return NextResponse.json({ ok: true, loop });
}

export async function POST(req: NextRequest) {
  let body: { mode?: string; objective?: string; execute?: boolean; checks?: string[]; max_iterations?: number };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: 'invalid_json' }, { status: 400 });
  }
  const mode = String(body?.mode || '').toLowerCase();
  const objective = String(body?.objective || '').trim();
  const pf = purpflow();
  if (!pf.MODES.includes(mode)) {
    return NextResponse.json({ ok: false, error: 'bad_mode', modes: pf.MODES }, { status: 400 });
  }
  if (!objective) {
    return NextResponse.json({ ok: false, error: 'objective_required' }, { status: 400 });
  }
  try {
    const loop = await pf.run(mode, objective, {
      execute: body?.execute === true,
      checks: Array.isArray(body?.checks) ? body.checks : undefined,
      max_iterations: body?.max_iterations,
    });
    return NextResponse.json({ ok: loop.status === 'done', loop });
  } catch (error: unknown) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

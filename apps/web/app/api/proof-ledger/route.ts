import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * /api/proof-ledger — read the durable receipt trail.
 *
 * The proof-ledger stores every state-changing action with claim + evidence +
 * verification + rollback. This is the anti-lying receipt trail: any UI/CLI
 * that wants to say "done" can be checked against it.
 *
 * GET ?limit=100                → recent receipts
 * GET ?agent=ROBOT              → filter by agent
 * GET ?jobId=abc                → all receipts for a job (chain view)
 * GET ?stats=1                  → totals + breakdown
 */
function ledger() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('../../../../../lib/proof-ledger');
}

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const l = ledger();
  try {
    if (searchParams.get('stats') === '1') {
      return NextResponse.json({ ok: true, stats: l.stats() });
    }
    const jobId = searchParams.get('jobId') || searchParams.get('taskId');
    if (jobId) {
      const rows = l.byTask(jobId);
      return NextResponse.json({ ok: true, jobId, count: rows.length, rows });
    }
    const filter: Record<string, string> = {};
    for (const k of ['agent', 'project', 'status', 'risk']) {
      const v = searchParams.get(k);
      if (v) filter[k] = v;
    }
    const limit = Math.max(1, Math.min(500, Number(searchParams.get('limit') || 100)));
    const rows = l.recent(limit, filter);
    return NextResponse.json({ ok: true, count: rows.length, filter, rows });
  } catch (error: unknown) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

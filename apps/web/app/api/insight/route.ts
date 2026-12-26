import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * /api/insight — mid-job learning. Capture a better way the instant it's found
 * (in chat or by an agent) and it becomes immediately recallable, so agents
 * adapt their tooling on the fly.
 *
 * POST { text, jobId?, kind? }        → capture an insight (instant)
 * POST { recall: "<query>" }          → recall learned better-ways (fresh)
 * GET  ?q=<query>                     → recall
 */
function insight() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('../../../../../lib/insight');
}

export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams.get('q') || 'better way to do this';
  try {
    const { insights, formatted } = await insight().recall(q, { limit: 6 });
    return NextResponse.json({ ok: true, count: insights.length, insights, formatted });
  } catch (error: unknown) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  let body: { text?: string; recall?: string; jobId?: string; kind?: string; importance?: number };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: 'invalid_json' }, { status: 400 });
  }
  try {
    if (body?.recall) {
      const { insights, formatted } = await insight().recall(body.recall, { limit: 6 });
      return NextResponse.json({ ok: true, count: insights.length, insights, formatted });
    }
    const text = String(body?.text || '').trim();
    if (!text) return NextResponse.json({ ok: false, error: 'text_or_recall_required' }, { status: 400 });
    const id = await insight().capture(text, { jobId: body?.jobId, kind: body?.kind, importance: body?.importance });
    return NextResponse.json({ ok: true, captured: !!id, memory_id: id });
  } catch (error: unknown) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

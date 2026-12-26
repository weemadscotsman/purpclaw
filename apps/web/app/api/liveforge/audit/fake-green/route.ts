import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  try {
    const surfaceId = req.nextUrl.searchParams.get('surfaceId');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const liveforge = require('../../../../../../../lib/liveforge.js');
    return NextResponse.json(liveforge.fakeGreenAudit(surfaceId || null));
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}

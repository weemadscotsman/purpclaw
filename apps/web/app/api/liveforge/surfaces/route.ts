import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const liveforge = require('../../../../../../lib/liveforge.js');
  return NextResponse.json({ ok: true, surfaces: liveforge.listSurfaces() });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const liveforge = require('../../../../../../lib/liveforge.js');
    return NextResponse.json({ ok: true, surface: liveforge.createSurface(body) });
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}

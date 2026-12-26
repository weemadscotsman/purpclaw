import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const body = await req.json();
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mycelium = require('../../../../../../../lib/mycelium.js');
  return NextResponse.json({ ok: true, replay: mycelium.replayPattern(body) });
}

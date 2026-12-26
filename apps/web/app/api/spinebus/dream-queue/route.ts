import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const spinebus = require('../../../../../../lib/spinebus.js');
  return NextResponse.json({ ok: true, dreamQueue: spinebus.readJsonl(spinebus.DREAM_QUEUE_FILE) });
}

export async function POST(req: NextRequest) {
  const body = await req.json();
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const spinebus = require('../../../../../../lib/spinebus.js');
  return NextResponse.json({ ok: true, dreamTask: spinebus.queueDreamTask(body) }, { status: 201 });
}

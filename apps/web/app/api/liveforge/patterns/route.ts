import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const liveforge = require('../../../../../../lib/liveforge.js');
  return NextResponse.json({ ok: true, patterns: liveforge.listApprovedPatterns() });
}

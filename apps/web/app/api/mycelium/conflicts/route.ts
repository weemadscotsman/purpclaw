import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mycelium = require('../../../../../../lib/mycelium.js');
  return NextResponse.json({ ok: true, conflicts: mycelium.listConflicts() });
}

export async function POST() {
  return GET();
}

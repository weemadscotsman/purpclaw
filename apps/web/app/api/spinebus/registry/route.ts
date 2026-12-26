import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const spinebus = require('../../../../../../lib/spinebus.js');
  return NextResponse.json({ ok: true, registry: spinebus.loadInvocationRegistry() });
}

import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mycelium = require('../../../../../../../lib/mycelium.js');
  const spore = mycelium.readSpores().find((s: { spore_id: string }) => s.spore_id === id);
  return spore ? NextResponse.json({ ok: true, spore }) : NextResponse.json({ ok: false, error: 'spore not found' }, { status: 404 });
}

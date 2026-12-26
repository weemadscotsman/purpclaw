import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const liveforge = require('../../../../../../../lib/liveforge.js');
    return NextResponse.json({ ok: true, patch: liveforge.readPatchPreview(id) });
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, { status: 404 });
  }
}

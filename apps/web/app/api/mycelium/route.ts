import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mycelium = require('../../../../../lib/mycelium.js');
  return NextResponse.json(mycelium.health());
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mycelium = require('../../../../../lib/mycelium.js');
    if (body.action === 'spore.write') return NextResponse.json({ ok: true, spore: mycelium.writeSpore(body) });
    if (body.action === 'nutrients') return NextResponse.json({ ok: true, bundle: mycelium.nutrientBundle(body) });
    if (body.action === 'warn') return NextResponse.json(mycelium.knownFailureWarning(body));
    if (body.action === 'promote') return NextResponse.json({ ok: true, pattern: mycelium.promotePattern(body) });
    return NextResponse.json({ ok: false, error: 'unknown action' }, { status: 400 });
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}

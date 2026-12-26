import { NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function pxpipe() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('../../../../../lib/pxpipe.js');
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const imagePath = searchParams.get('imagePath') || searchParams.get('path');
  if (!imagePath) {
    return NextResponse.json({
      ok: true,
      name: 'pxpipe',
      actions: ['encode', 'decode', 'info'],
      description: 'Encode large text into PNG pixels for artifact-based token parking, then decode it back when needed.',
    });
  }
  try {
    return NextResponse.json(pxpipe().info({ imagePath }));
  } catch (error: unknown) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 400 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const action = body.action || 'encode';
    if (action === 'encode') {
      return NextResponse.json(pxpipe().encodeText({
        text: body.text,
        outPath: body.outPath,
        outDir: body.outDir,
        label: body.label,
        compress: body.compress !== false,
      }));
    }
    if (action === 'decode') {
      const result = pxpipe().decodeText({ imagePath: body.imagePath || body.path });
      return NextResponse.json(body.includeText === false ? { ...result, text: undefined } : result);
    }
    if (action === 'info') {
      return NextResponse.json(pxpipe().info({ imagePath: body.imagePath || body.path }));
    }
    return NextResponse.json({ ok: false, error: `unknown action: ${action}` }, { status: 400 });
  } catch (error: unknown) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 400 });
  }
}

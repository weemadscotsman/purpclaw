import { NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

async function service() {
  const cwd = process.cwd().replaceAll('\\', '/');
  const entry = resolve(cwd, cwd.endsWith('/apps/web') ? '../..' : '.', 'lib/proofmesh/market-lab.mjs');
  if (!existsSync(entry)) return null;
  return import(/* webpackIgnore: true */ pathToFileURL(entry).href);
}

function actionName(parts: string[] | undefined) {
  return (parts || []).join('/');
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ action?: string[] }> }) {
  try {
    const { action } = await ctx.params;
    const name = actionName(action) || 'state';
    const lab = await service();
    if (!lab) return NextResponse.json({ error: 'Market Lab is not installed' }, { status: 503 });

    if (name === 'state' || name === 'export') {
      return NextResponse.json(lab.currentState(), { headers: { 'Cache-Control': 'no-store' } });
    }

    if (name === 'verify-receipt') {
      const receiptId = req.nextUrl.searchParams.get('receipt') || req.nextUrl.searchParams.get('receiptId');
      if (!receiptId) return NextResponse.json({ valid: false, error: 'missing receipt id' }, { status: 400 });
      return NextResponse.json(lab.verifyReceipt(receiptId), { headers: { 'Cache-Control': 'no-store' } });
    }

    return NextResponse.json({ error: 'not found', path: `/api/proofmesh/${name}` }, { status: 404 });
  } catch (error: unknown) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ action?: string[] }> }) {
  try {
    const { action } = await ctx.params;
    const name = actionName(action);
    const body = await req.json().catch(() => ({}));
    const lab = await service();
    if (!lab) return NextResponse.json({ error: 'Market Lab is not installed' }, { status: 503 });
    return NextResponse.json(lab.action(name, body), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error: unknown) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

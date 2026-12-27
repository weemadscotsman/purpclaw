import { NextResponse } from 'next/server';
import { browse, collections } from '../../../../../../lib/runtime/community.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(req: Request) {
  const p = new URL(req.url).searchParams;
  const collection = p.get('collection') || 'models';
  if (!collections.includes(collection)) return NextResponse.json({error:'Unknown collection'}, {status:400});
  return NextResponse.json(browse({collection, q:p.get('q') || '', category:p.get('category') || '',
    offset:Number(p.get('offset')) || 0, limit:20}));
}

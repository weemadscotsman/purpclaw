import { NextRequest, NextResponse } from 'next/server';
import { checkOperator } from '../_lib/operator-auth';
import { checkRateLimit } from '../_lib/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function lifecycle() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('../../../../../lib/lifecycle-actions.js');
}

export async function GET() {
  return NextResponse.json({ ok: true, capabilities: lifecycle().list() }, { headers: { 'cache-control': 'no-store' } });
}

export async function POST(req: NextRequest) {
  const auth = checkOperator(req);
  if (!auth.ok) return (auth as { ok: false; response: NextResponse }).response;
  const limited = checkRateLimit(req, 'lifecycle-action', 20);
  if (limited) return limited;
  const body = await req.json().catch(() => ({}));
  const capability = String(body.capability || '').trim();
  const action = String(body.action || '').trim();
  if (!capability || !action) return NextResponse.json({ ok: false, error: 'capability and action required' }, { status: 400 });
  const surface = body.surface === 'mobile' ? 'mobile' : 'web';
  const result = await lifecycle().run(capability, action, { ...body.options, ...body, surface });
  return NextResponse.json(result, { status: result.ok ? 200 : 400 });
}

import { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { cliRoute } from '../_cli-bridge';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const trace = require('../../../../../lib/trace-store');
  const jobId = req.nextUrl.searchParams.get('jobId');
  const tail = Math.min(200, Math.max(1, Number(req.nextUrl.searchParams.get('tail')) || 8));
  const events = trace.recent(500)
    .filter((event: { jobId?: string }) => !jobId || event.jobId === jobId)
    .slice(-tail);
  return NextResponse.json({ ok: true, mode: 'snapshot', jobId, count: events.length, events });
}

export async function POST(req: NextRequest) {
  return cliRoute(req, 'watch');
}

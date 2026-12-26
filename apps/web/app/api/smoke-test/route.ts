import { NextRequest } from 'next/server';
import { cliRoute } from '../_cli-bridge';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  return cliRoute(req, 'smoke-test', ['--json']);
}

export async function POST(req: NextRequest) {
  return cliRoute(req, 'smoke-test');
}

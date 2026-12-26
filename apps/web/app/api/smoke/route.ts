import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * /api/smoke — the CLI's self-test, callable from chat/UI.
 *
 * GET                 → return the last written report from disk (cheap)
 * GET  ?fresh=1       → run the smoke test now, then return the fresh report
 * POST { only?: str } → run one layer only ("chain", "purpflow", etc.)
 *
 * Composes with GET /api/proof-ledger and /api/parity — those tell you what
 * the system CAN do; smoke tells you what it just did, live.
 */

function loadCached() {
  const fs = require('fs');
  const path = require('path');
  const p = path.join(process.cwd(), 'public', 'showcase', 'smoke-report.json');
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function runFresh(only?: string): Promise<{ ok: boolean; code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { execSafe } = require('../../../../../lib/child-registry');
    const path = require('path');
    const script = path.join(process.cwd(), 'scripts', 'smoke-test.mjs');
    const args = ['--json'];
    if (only) args.push('--only', only);
    execSafe(process.execPath, [script, ...args], { timeoutMs: 180000, cwd: process.cwd() })
      .then((r: { ok: boolean; code: number; stdout: string; stderr: string }) => resolve(r))
      .catch((e: Error) => resolve({ ok: false, code: -1, stdout: '', stderr: e.message }));
  });
}

export async function GET(req: NextRequest) {
  if (req.nextUrl.searchParams.get('fresh') === '1') {
    const only = req.nextUrl.searchParams.get('only') || undefined;
    const r = await runFresh(only);
    // The script writes the report to disk on completion; return the newest.
    const cached = loadCached();
    return NextResponse.json({ ok: r.ok, fresh: true, ran_ok: r.code === 0, report: cached, code: r.code });
  }
  const report = loadCached();
  if (!report) {
    return NextResponse.json({ ok: false, error: 'no_report', hint: 'GET ?fresh=1 to run one' }, { status: 404 });
  }
  return NextResponse.json({ ok: report.failed === 0, report });
}

export async function POST(req: NextRequest) {
  let body: { only?: string };
  try { body = await req.json(); } catch { body = {}; }
  const r = await runFresh(body?.only);
  const cached = loadCached();
  return NextResponse.json({ ok: r.ok && r.code === 0, ran_ok: r.code === 0, report: cached });
}

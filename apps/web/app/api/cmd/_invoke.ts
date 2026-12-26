import { NextRequest, NextResponse } from 'next/server';

const DESTRUCTIVE = new Set([
  'start', 'stop', 'restart', 'init', 'install', 'rollback', 'approve', 'reject',
  'bg', 'run', 'forge', 'lora', 'awaken', 'voice', 'browser', 'browse', 'code',
  'github', 'gitx', 'remotion', 'squad', 'spaghetti', 'dream', 'look', 'commit',
  'reset', 'cleanup', 'gc', 'safe-start', 'safe-stop', 'safestart', 'safestop',
]);

function runCli(command: string, args: string[], timeoutMs = 60000): Promise<{ ok: boolean; code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { execSafe } = require('../../../../../lib/child-registry');
    const path = require('path');
    const bin = path.join(process.cwd(), 'bin', 'purpclaw.js');
    execSafe(process.execPath, [bin, command, ...args], { timeoutMs, cwd: process.cwd(), env: { ...process.env, PURPCLAW_NO_BANNER: '1' } })
      .then((r: { ok: boolean; code: number; stdout: string; stderr: string }) => resolve(r))
      .catch((e: Error) => resolve({ ok: false, code: -1, stdout: '', stderr: e.message }));
  });
}

export function makeCmdRoute(command: string) {
  return {
    GET() {
      return NextResponse.json({
        ok: true,
        command,
        route: `/api/cmd/${command}`,
        execution: 'POST only',
        destructiveRequiresAllowWrite: DESTRUCTIVE.has(command),
      });
    },
    async POST(req: NextRequest) {
      let body: { args?: string[]; allowWrite?: boolean; timeoutMs?: number };
      try { body = await req.json(); }
      catch { return NextResponse.json({ ok: false, error: 'invalid_json' }, { status: 400 }); }
      if (DESTRUCTIVE.has(command) && body?.allowWrite !== true) {
        return NextResponse.json({ ok: false, error: 'destructive_requires_allow_write', hint: 'set allowWrite: true' }, { status: 403 });
      }
      const args = Array.isArray(body?.args) ? body.args.filter(a => typeof a === 'string').slice(0, 30) : [];
      const timeoutMs = Math.min(300000, Math.max(1000, Number(body?.timeoutMs) || 60000));
      const r = await runCli(command, args, timeoutMs);
      return NextResponse.json({
        ok: r.ok,
        code: r.code,
        command,
        args,
        stdout: r.stdout.slice(-8000),
        stderr: r.stderr.slice(-4000),
        truncated: r.stdout.length > 8000,
      });
    },
  };
}

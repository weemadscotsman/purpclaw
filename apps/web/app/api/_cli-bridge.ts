import { NextRequest, NextResponse } from 'next/server';

type CliRun = { ok: boolean; code: number; stdout: string; stderr: string };

export async function readCliArgs(req: NextRequest): Promise<{ args: string[]; timeoutMs: number }> {
  if (req.method === 'GET') {
    return {
      args: req.nextUrl.searchParams.getAll('arg').slice(0, 20),
      timeoutMs: boundedTimeout(req.nextUrl.searchParams.get('timeoutMs')),
    };
  }

  try {
    const body = await req.json();
    return {
      args: Array.isArray(body?.args) ? body.args.filter((a: unknown) => typeof a === 'string').slice(0, 20) : [],
      timeoutMs: boundedTimeout(body?.timeoutMs),
    };
  } catch {
    return { args: [], timeoutMs: 60000 };
  }
}

export async function cliRoute(req: NextRequest, command: string, defaultArgs: string[] = []) {
  const { args, timeoutMs } = await readCliArgs(req);
  const result = await runCli(command, [...defaultArgs, ...args], timeoutMs);
  return NextResponse.json({
    ok: result.ok,
    code: result.code,
    command,
    args: [...defaultArgs, ...args],
    stdout: result.stdout.slice(-8000),
    stderr: result.stderr.slice(-4000),
    truncated: result.stdout.length > 8000,
  }, { status: result.ok ? 200 : 500 });
}

function boundedTimeout(value: unknown) {
  return Math.min(300000, Math.max(1000, Number(value) || 60000));
}

function runCli(command: string, args: string[], timeoutMs: number): Promise<CliRun> {
  return new Promise((resolve) => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { execSafe } = require('../../../../lib/child-registry');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const path = require('path');
    const bin = path.join(process.cwd(), 'bin', 'purpclaw.js');
    execSafe(process.execPath, [bin, command, ...args], {
      timeoutMs,
      cwd: process.cwd(),
      env: { ...process.env, PURPCLAW_NO_BANNER: '1' },
    })
      .then((r: CliRun) => resolve(r))
      .catch((e: Error) => resolve({ ok: false, code: -1, stdout: '', stderr: e.message }));
  });
}

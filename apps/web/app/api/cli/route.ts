import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * /api/cli — invoke ANY CLI command from chat/UI.
 *
 * The reverse of /api/api-call: the CLI has ~180 commands; only ~40 have a
 * hand-written API route. This is the generic bridge so any CLI-only command
 * is reachable from the main UI or a chat request. Gated to a safelist of
 * READ-ONLY / operator-safe commands by default; destructive ones require
 * ?allow_write=1 explicitly (auditable, never silent).
 *
 * POST { command, args?[], allowWrite? }
 * GET  ?list=1  → what's safelisted (discovery)
 */

const READ_ONLY_SAFE = new Set([
  'status', 'doctor', 'pulse', 'stack', 'agents', 'workflows', 'jobs', 'queue',
  'memory', 'receipts', 'ledger', 'chain', 'spine', 'parity-audit', 'parity',
  'insight', 'steer', 'purpflow', 'audit', 'introspect', 'features', 'feature',
  'capabilities', 'capability', 'surfaces', 'context', 'model', 'models',
  'heartbeat', 'mission-data', 'sessions', 'ollama', 'personality', 'missions',
  'harness-missions',
  'agent-scores', 'api-mega-list', 'bridge', 'cli', 'computer-use', 'discover',
  'benchmark', 'odysseus',
  'event-timeline', 'eventbus', 'evolution', 'gatekeeper-status',
  'harness-benchmarks', 'host-telemetry', 'internal', 'llm-config',
  'llm-ledger', 'llm-status', 'manifest', 'mochi-action', 'orchestrate',
  'output', 'playwright', 'preprompt', 'proof', 'proof-ledger', 'pxpipe',
  'registry', 'rules', 'sampler', 'service-proxy', 'settings',
  'skill-amendments', 'spine-health', 'stack-whoami', 'thringlets', 'tower',
  'trace', 'upload', 'voice-command', 'yo',
  'profiles', 'weather', 'weatherman', 'oracle', 'forecast', 'souls', 'council',
  'studio', 'timeline', 'presence', 'residue', 'donor', 'next', 'helpme',
  'workflow', 'drift', 'evolve', 'autoresearch', 'auto-research', 'logs',
  'config', 'crew', 'pipeline', 'llm', 'research', 'intelligence', 'cognition',
  'cog', 'whoami', 'about', 'pool', 'registries', 'registry-audit', 'hivemind',
  'spring', 'roster', 'action', 'do', 'help',
]);

const DESTRUCTIVE = new Set([
  'start', 'stop', 'restart', 'init', 'install', 'rollback', 'approve', 'reject',
  'bg', 'run', 'forge', 'lora', 'awaken', 'voice', 'browser', 'browse', 'code',
  'github', 'gitx', 'remotion', 'squad', 'spaghetti', 'dream', 'look',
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

export async function GET(req: NextRequest) {
  if (req.nextUrl.searchParams.get('list') === '1') {
    return NextResponse.json({
      ok: true,
      read_only_safelist: [...READ_ONLY_SAFE].sort(),
      destructive_requires_allow_write: [...DESTRUCTIVE].sort(),
      note: 'POST { command, args?, allowWrite? } — every call runs bin/purpclaw.js via execSafe (spawn-tracked, timeout-bounded).',
    });
  }
  return NextResponse.json({ ok: false, error: 'use POST or ?list=1' }, { status: 405 });
}

export async function POST(req: NextRequest) {
  let body: { command?: string; args?: string[]; allowWrite?: boolean; timeoutMs?: number };
  try { body = await req.json(); }
  catch { return NextResponse.json({ ok: false, error: 'invalid_json' }, { status: 400 }); }

  const command = String(body?.command || '').trim().toLowerCase();
  if (!command) return NextResponse.json({ ok: false, error: 'command_required' }, { status: 400 });
  if (/[^a-z0-9_-]/.test(command)) return NextResponse.json({ ok: false, error: 'bad_command_chars' }, { status: 400 });

  const args = Array.isArray(body?.args) ? body.args.filter(a => typeof a === 'string').slice(0, 20) : [];
  const isSafe = READ_ONLY_SAFE.has(command);
  const isDestructive = DESTRUCTIVE.has(command);
  const allowWrite = body?.allowWrite === true;

  if (!isSafe && !isDestructive) {
    return NextResponse.json({ ok: false, error: 'command_not_in_safelist', hint: 'GET /api/cli?list=1' }, { status: 403 });
  }
  if (isDestructive && !allowWrite) {
    return NextResponse.json({ ok: false, error: 'destructive_requires_allow_write', hint: 'set allowWrite: true' }, { status: 403 });
  }

  const timeoutMs = Math.min(300000, Math.max(1000, Number(body?.timeoutMs) || 60000));
  const r = await runCli(command, args, timeoutMs);
  return NextResponse.json({
    ok: r.ok, code: r.code,
    command, args,
    stdout: r.stdout.slice(-8000),
    stderr: r.stderr.slice(-4000),
    truncated: r.stdout.length > 8000,
  });
}

import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * /api/spine — one map of every spine surface and how to reach it from CLI or API.
 *
 * The parity manifesto in one call: any surface here can be driven identically
 * from `purpclaw <cmd>`, from `POST /api/<surface>`, or from the main UI. This
 * is the discovery door — chat/UI/CLI/agents can all fetch it and know what's
 * available. Kept simple + hand-authored so it's a real contract, not a scan.
 */

const SURFACES = [
  {
    surface: 'steer',
    owns: 'where a chat request goes (chat/agent/skill/swarm/research/job)',
    cli: 'purpclaw steer "<message>" [--execute]',
    api: { method: 'POST', path: '/api/steer', body: '{ message, execute?, mode? }' },
    returns: '{ route, area, confidence, reason, delegated, jobId? }',
    example: '{ "message": "build a JWT login page" }',
  },
  {
    surface: 'stack',
    owns: 'one source of truth per concern + backend decides best course',
    cli: 'purpclaw stack',
    api: { method: 'GET|POST', path: '/api/stack', body: '{ concern, message?/task? }' },
    returns: '{ sources, audit } | { concern, decision }',
    example: '{ "concern": "agent", "task": "review rust security" }',
  },
  {
    surface: 'purpflow',
    owns: 'controlled recursion loops with receipts + real stop rules',
    cli: 'purpclaw purpflow <mode> "<objective>"',
    api: { method: 'GET|POST', path: '/api/purpflow', body: '{ mode, objective, execute?, checks? }' },
    returns: '{ loop: { status, receipts, stop_conditions, stopped_by } }',
    example: '{ "mode": "prove", "objective": "truth manifest current", "checks": ["truth:check"] }',
  },
  {
    surface: 'insight',
    owns: 'mid-job learning: capture a better way, instantly recallable',
    cli: 'purpclaw insight "<lesson>" | insight recall "<query>"',
    api: { method: 'GET|POST', path: '/api/insight', body: '{ text, jobId?, kind? } | { recall }' },
    returns: '{ captured, memory_id } | { insights[], formatted }',
    example: '{ "text": "prefer node-direct over npm.cmd on win32", "kind": "tooling" }',
  },
  {
    surface: 'proof-ledger',
    owns: 'durable receipts trail (anti-lying evidence) with fake-green detection',
    cli: 'purpclaw receipts [stats|job <id>|agent <name>|fails]',
    api: { method: 'GET', path: '/api/proof-ledger', body: 'query: ?stats=1 | ?jobId= | ?agent=' },
    returns: '{ rows[] } | { stats: { total, verified, failed, fake_greens } }',
    example: 'GET /api/proof-ledger?stats=1',
  },
  {
    surface: 'chain',
    owns: 'per-job start→finish chain with exact failure pinpoint',
    cli: 'purpclaw chain [<jobId>]',
    api: { method: 'GET', path: '/api/kernel/jobs/[id]', body: 'path: jobId' },
    returns: '{ chain: { steps[], failedAt, status } }',
    example: 'GET /api/kernel/jobs/JOB-123',
  },
  {
    surface: 'doctor',
    owns: 'operator sanity check — repo + stack + services + memory + manifest',
    cli: 'purpclaw doctor',
    api: { method: 'GET', path: '/api/doctor', body: 'none' },
    returns: '{ ok, checks[{label,ok,detail}], summary }',
    example: 'GET /api/doctor',
  },
];

export async function GET(_req: NextRequest) {
  return NextResponse.json({
    ok: true,
    principle: 'One door per concern. Anything on CLI works via API; anything via API works on CLI.',
    surfaces: SURFACES,
    count: SURFACES.length,
    // Every surface also has a truth-manifest block so the honest state is
    // always inspectable at /showcase/truth-manifest.json (npm run truth).
    manifest: '/showcase/truth-manifest.json',
  });
}

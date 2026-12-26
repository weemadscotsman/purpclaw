import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * /api/doctor — the operator sanity check, callable from chat/UI/CLI.
 *
 * Mirrors `purpclaw doctor` at the API layer so chat and the main UI can ask
 * "are you healthy?" the same way the CLI does. Composes the same primitives
 * (service_registry ports, stack-truth self-audit, memory reachability).
 *
 * GET → { ok, checks[], summary }
 *   checks[i] = { label, ok, detail }
 */

type Check = { label: string; ok: boolean; detail: string };

async function ping(port: number, path: string, timeoutMs = 1200): Promise<boolean> {
  return new Promise((resolve) => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const http = require('http');
    const req = http.request({ hostname: '127.0.0.1', port, path, method: 'GET' }, (res: { statusCode: number }) => {
      resolve(res.statusCode < 500);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(timeoutMs, () => { req.destroy(); resolve(false); });
    req.end();
  });
}

export async function GET(_req: NextRequest) {
  const checks: Check[] = [];
  const add = (label: string, ok: boolean, detail = '') => checks.push({ label, ok: Boolean(ok), detail });

  // 1) Repo skeleton — same as CLI doctor.
  const fs = require('fs');
  const path = require('path');
  const cwd = process.cwd();
  add('package.json', fs.existsSync(path.join(cwd, 'package.json')), 'runtime manifest');
  add('service_registry.js', fs.existsSync(path.join(cwd, 'service_registry.js')), 'single service map');
  add('ecosystem.config.js', fs.existsSync(path.join(cwd, 'ecosystem.config.js')), 'PM2 service config');
  add('.env', fs.existsSync(path.join(cwd, '.env')), 'local keys/config');

  // 2) Stack sources-of-truth — every concern owned by one live module.
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const stack = require('../../../../../lib/stack-truth');
    const a = stack.audit();
    add('stack-truth', a.ok, `${Object.keys(a.concerns).length} concerns, ${a.problems.length} problem(s)`);
  } catch (e) { add('stack-truth', false, e instanceof Error ? e.message : String(e)); }

  // 3) Registered services — probe every /health for real.
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const registry = require('../../../../../service_registry');
    const services = (registry.getServices && registry.getServices()) || [];
    let up = 0, down = 0;
    for (const s of services) {
      if (!s.healthPort || !s.healthPath) continue;
      const ok = await ping(s.healthPort, s.healthPath);
      add(`${s.name} (${s.group})`, s.required ? ok : true, `${ok ? 'online' : 'offline'} :${s.healthPort}${s.healthPath}`);
      if (ok) up++; else down++;
    }
    add('services summary', down === 0, `${up} up / ${down} down (${services.length} total)`);
  } catch (e) { add('services', false, e instanceof Error ? e.message : String(e)); }

  // 4) Memory reachability (the one door).
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mem = require('../../../../../lib/memory-client');
    const online = await mem.isOnline();
    add('memory spine :7880', online, online ? 'reachable' : 'offline — permanent/persistent writes rely on this');
  } catch (e) { add('memory spine :7880', false, e instanceof Error ? e.message : String(e)); }

  // 5) Truth manifest — the one honest number source.
  try {
    const manifestPath = path.join(cwd, 'public', 'showcase', 'truth-manifest.json');
    const stat = fs.statSync(manifestPath);
    const ageMin = Math.round((Date.now() - stat.mtimeMs) / 60000);
    add('truth-manifest.json', true, `${ageMin} minute(s) old (regen: npm run truth)`);
  } catch { add('truth-manifest.json', false, 'missing — run npm run truth'); }

  const failures = checks.filter(c => !c.ok).length;
  return NextResponse.json({
    ok: failures === 0,
    checks,
    summary: { total: checks.length, passed: checks.length - failures, failed: failures },
    hint: failures ? 'run `purpclaw doctor` for full detail, or `purpclaw safe-start --core` to boot services' : 'all clear',
  });
}

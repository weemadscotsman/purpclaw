'use strict';
/**
 * lib/commands/browser.js — the operator's own hands on the browser.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * TWO HALVES, DELIBERATELY ASYMMETRIC
 *   The drive/act verbs (open, content, click, type, screenshot, tabs, smoke)
 *   reach the browser through exactly one wire: POST /api/tools/call on the
 *   local API port. Nothing here drives a browser directly.
 *
 *   The control verbs (policy, status, stop) never touch that wire at all.
 *   They read and write the browse control plane in lib/browse-policy.js, which
 *   lives on local disk. That asymmetry is the point: the operator must be able
 *   to inspect the policy, read the session identity and pull the panic button
 *   while the API service is down, misbehaving, or wedged. A control surface
 *   that is only reachable through the thing it controls is not a control
 *   surface.
 *
 * WHY EVERY DRIVE VERB IS GATED
 *   browse-policy.evaluate() is the single authority for "may the browser go
 *   there" — it mints ALLOW | DENY | ASK and nothing else may re-implement it.
 *   This module CONSUMES that verdict; it never decides one. A refusal is
 *   surfaced verbatim (code + reason) rather than swallowed, because a gate
 *   that fails quietly is indistinguishable from a gate that is not there.
 *
 * WHY operatorInitiated IS TRUE HERE
 *   A typed `purpclaw browse open <url>` IS the operator's own hands. Treating
 *   it as if the model were acting unattended would mean the operator cannot
 *   drive their own browser without an approval round-trip. So the CLI is
 *   marked operator-initiated, which clears an ASK (never a DENY) inside the
 *   policy module. The kill switch, the deny list, the hard-deny metadata
 *   endpoints and private-egress refusal all still apply — operator-initiated
 *   is not a master key, and this file does not pretend otherwise.
 *
 * WHY AFFINITY IS ENFORCED HERE
 *   A browserId printed by `browse status` is a handle to one specific live
 *   browser. If that browser is relaunched, the handle is stale and acting on
 *   it lands on whatever page happens to be in front — which is how a click
 *   ends up somewhere the operator never aimed it. So an explicit
 *   `--browser-id` is checked against the live session on every call and a
 *   stale one is REFUSED (STALE_SESSION), not silently re-pointed. Omitting the
 *   flag claims affinity to the session read a moment ago, which is true.
 *
 * EXIT CODES (scripts depend on these; do not collapse them)
 *   0  the call went through, or the control verb reported its state
 *   1  operational failure — the API was unreachable, the tool errored
 *   2  usage error — missing argument, unknown subcommand
 *   3  REFUSED — browse-policy returned DENY or ASK. The command did not run.
 *      Distinct from 1 on purpose: a refusal is a working gate, not a broken
 *      wire, and an operator debugging "why didn't my command run" needs to be
 *      able to tell those apart.
 */

const crypto = require('crypto');
const path = require('path');

// The control plane. Required through lib/ rather than a bare relative path so
// a broken require is reported as a refusal below instead of taking the whole
// CLI down at load — a module that throws on require is DEAD in the capability
// health sense, and the operator would lose `browse stop` along with everything
// else.
let BROWSE = null;
let BROWSE_ERROR = null;
try {
  BROWSE = require(path.join(__dirname, '..', 'browse-policy.js'));
} catch (e) {
  BROWSE_ERROR = (e && e.message) ? e.message : String(e);
}

const EXIT_OK = 0;
const EXIT_FAIL = 1;
const EXIT_USAGE = 2;
const EXIT_REFUSED = 3;

const API_TIMEOUT_MS = 60000;

// Smoke defaults to a PUBLIC url on purpose. It used to default to the
// loopback API health endpoint, which the shipped policy refuses as private
// egress — so the out-of-the-box smoke test could only ever report PRIVATE_EGRESS
// and tell the operator nothing about the browser. A smoke test that needs an
// allow-list opt-in before it can test anything is a bad smoke test. Pass a
// loopback url explicitly and the gate applies exactly as it does anywhere else.
const SMOKE_DEFAULT_URL = 'https://example.com';

// ── wire ───────────────────────────────────────────────────────────────────

function toolCall(ctx, name, args) {
  return ctx.httpPost(ctx.PORTS.api || 7780, '/api/tools/call', { name, arguments: args || {} }, API_TIMEOUT_MS);
}

function textFromToolResponse(resp) {
  const body = resp && resp.body ? resp.body : resp;
  return (body && body.content && body.content[0] && body.content[0].text)
    || (body && body.error)
    || JSON.stringify(body, null, 2);
}

// ── argument parsing ───────────────────────────────────────────────────────

/**
 * Split argv into positionals and flags.
 *
 * This exists because the previous implementation found "the first thing that
 * is not a flag" with `rest.find(a => !a.startsWith('--'))` and then, for
 * `type`, did `rest.join(' ')` over the WHOLE remainder. `browse type hello
 * --json` therefore typed the literal string "--json" into the page. Flags are
 * separated from positionals once, here, and every verb consumes positionals
 * only.
 *
 * @param {string[]} args
 * @returns {{positional: string[], flags: object}}
 */
function parseFlags(args) {
  const flags = {};
  const positional = [];
  const valued = { 'browser-id': 'browserId', profile: 'profile', reason: 'reason' };

  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '--') { positional.push(...args.slice(i + 1)); break; }
    if (!a.startsWith('--')) { positional.push(a); continue; }

    const eq = a.indexOf('=');
    const name = eq === -1 ? a.slice(2) : a.slice(2, eq);
    if (eq !== -1) { flags[valued[name] || name] = a.slice(eq + 1); continue; }
    if (Object.prototype.hasOwnProperty.call(valued, name)) { flags[valued[name]] = args[++i]; continue; }
    flags[name] = true;
  }
  return { positional, flags };
}

// ── control-plane access ───────────────────────────────────────────────────

/**
 * The live session, or an honest null. Never throws: a caller that cannot read
 * the session must still be able to print a refusal.
 * @returns {{browserId: string, mintedAt: ?string, lastActiveAt: ?string}|null}
 */
function liveSession() {
  if (!BROWSE) return null;
  try {
    const s = typeof BROWSE.session === 'function' ? BROWSE.session() : null;
    return s && s.browserId ? s : null;
  } catch { return null; }
}

/**
 * Ask browse-policy whether this call may proceed, and shape the answer for a
 * human.
 *
 * The policy module is the only thing that mints verdicts. If it could not be
 * loaded we refuse rather than browse ungated — an absent gate is not a
 * permissive gate.
 *
 * @param {string} tool
 * @param {string|null} url
 * @param {{browserId?: string|null, profile?: string|null}} opts
 * @returns {{ok: boolean, blocked: boolean, decision: string, code: string,
 *            reason: string, verdict: object}}
 */
function gate(tool, url, opts = {}) {
  if (!BROWSE || typeof BROWSE.evaluate !== 'function') {
    return {
      ok: false, blocked: true, decision: 'DENY', code: 'POLICY_UNAVAILABLE',
      reason: 'browse policy could not be loaded (' + (BROWSE_ERROR || 'unknown') + ') — refusing rather than browsing ungated',
      verdict: { decision: 'DENY', blocked: true, code: 'POLICY_UNAVAILABLE', reason: 'policy module unavailable' },
    };
  }

  const live = liveSession();
  // An explicit handle is checked as presented, so a stale one is caught. With
  // no explicit handle the CLI claims the session it just read — that claim is
  // true, and it stamps the audit trail with the browser the call ran under.
  const browserId = (opts.browserId && String(opts.browserId).trim()) || (live && live.browserId) || null;

  let v;
  try {
    v = BROWSE.evaluate({
      tool,
      url: url || null,
      browserId,
      // The operator typed this. See the header: clears ASK, never DENY.
      operatorInitiated: true,
      ...(opts.profile ? { profile: String(opts.profile) } : {}),
    });
  } catch (e) {
    return {
      ok: false, blocked: true, decision: 'DENY', code: 'POLICY_ERROR',
      reason: 'browse policy threw while evaluating this call: ' + ((e && e.message) || e),
      verdict: { decision: 'DENY', blocked: true, code: 'POLICY_ERROR' },
    };
  }

  // ALLOW only. ASK is deliberately NOT treated as a pass: it means "route this
  // through the approval queue", and the CLI has no queue to route it through.
  // A surviving ASK therefore means the operator configured
  // operatorInitiatedClearsAsk:false, i.e. they asked for this to be gated.
  return { ok: v.decision === 'ALLOW', blocked: v.blocked === true, ...v, verdict: v };
}

/** Print a refusal. Same words in --json and text mode, so both are auditable. */
function emitRefusal(g, ctx, wantJson, action) {
  const payload = {
    ok: false,
    refused: true,
    action,
    decision: g.decision,
    code: g.code,
    reason: g.reason,
    host: g.host || null,
    url: g.url || null,
    tool: g.tool || null,
  };
  if (wantJson) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    const { C, col } = ctx;
    const mark = g.decision === 'DENY' ? col(C.red, 'x') : col(C.yellow, '!');
    console.error('');
    console.error(`  ${mark} ${col(C.bold || C.white, 'browse refused: ' + action)}  ${col(C.gray, '[' + g.decision + ' / ' + g.code + ']')}`);
    console.error(`    ${g.reason}`);
    if (g.decision === 'ASK') {
      console.error(`    ${col(C.gray, 'ASK is not a pass. This call needs approval through the normal queue; the CLI does not self-approve.')}`);
    }
    console.error('');
  }
  process.exitCode = EXIT_REFUSED;
  return payload;
}

// ── presentation helpers ───────────────────────────────────────────────────

function c(ctx, color, value) {
  return ctx.col ? ctx.col(ctx.C[color] || color, value) : value;
}

function kv(ctx, label, value, color) {
  console.log(`  ${c(ctx, 'gray', label.padEnd(16))} ${color ? c(ctx, color, String(value)) : String(value)}`);
}

function list(ctx, values, empty) {
  if (!values || !values.length) return c(ctx, 'gray', empty || '(none)');
  return values.join(', ');
}

// ── control verb: policy ───────────────────────────────────────────────────

const POLICY_USAGE = [
  ['policy', 'show the effective policy, kill switch, session and budget'],
  ['policy allow <host>', 'allow a host (and its subdomains) to be browsed'],
  ['policy deny <host>', 'deny a host (and its subdomains); wins over allow'],
  ['policy kill [on|off] [--reason <text>]', 'engage or release the panic button'],
  ['start | stop', 'resume browsing / engage the kill switch (stop rotates the session handle)'],
  ['policy budget <calls> [hosts] [windowMs]', 'cap calls/hosts per window; 0 disables'],
  ['policy budget reset', 'zero the counters in the current window'],
  ['policy audit [n] [--decision DENY] [--host <h>] [--tool <t>]', 'read the decision trail, newest first'],
];

function showPolicy(ctx, wantJson) {
  const s = BROWSE.summary();
  const p = s.policy || {};
  const ks = s.killSwitch || {};
  const b = s.budget || {};
  const sess = s.session || {};

  if (wantJson) {
    console.log(JSON.stringify({
      policy: p,
      killSwitch: ks,
      budget: b,
      session: sess,
      paths: s.paths,
      usagePersisted: BROWSE.usagePersisted(),
    }, null, 2));
    return;
  }

  ctx.banner();
  ctx.sectionHead('  BROWSE POLICY');
  kv(ctx, 'profile', p.profile, 'cyan');
  kv(ctx, 'schemes', list(ctx, p.schemes), 'cyan');
  kv(ctx, 'allowHosts', list(ctx, p.allowHosts, '(none — private/loopback egress is refused)'), 'green');
  kv(ctx, 'denyHosts', list(ctx, p.denyHosts), 'red');
  kv(ctx, 'hardDeny', list(ctx, p.hardDenyHosts, '(none)'), 'red');
  kv(ctx, 'kill switch', ks.on ? ('ON — ' + (ks.reason || 'no reason')) : 'off',
    ks.on ? 'red' : 'green');
  if (ks.on && ks.engagedAt) kv(ctx, '  engaged', `${ks.engagedAt}${ks.engagedBy ? ' by ' + ks.engagedBy : ''}`, 'gray');
  kv(ctx, 'op clears ASK', p.operatorInitiatedClearsAsk === false ? 'no' : 'yes', 'gray');
  kv(ctx, 'op clears DENY', p.operatorInitiatedClearsDeny === true ? 'yes (operator denials are bypassable)' : 'no (denials are sticky)', 'gray');
  kv(ctx, 'enforce affinity', (p.session || {}).enforceAffinity === false ? 'no' : 'yes', 'gray');
  kv(ctx, 'budget', b.enabled ? `${b.calls} call(s) / ${b.hostCount} host(s) in window` : 'disabled', b.enabled ? 'yellow' : 'gray');
  if (b.enabled) {
    kv(ctx, '  limits', `maxCalls=${b.maxCalls} maxHosts=${b.maxHosts} window=${b.maxMs}ms exceeded=${b.exceeded}`, 'gray');
  }
  kv(ctx, 'budget durable', BROWSE.usagePersisted() ? 'yes' : 'NO — disk not writable, cap is in-memory only', BROWSE.usagePersisted() ? 'gray' : 'red');
  kv(ctx, 'session', sess.browserId, 'cyan');
  kv(ctx, '  minted', sess.mintedAt || 'unknown', 'gray');
  kv(ctx, '  last active', sess.lastActiveAt || 'never', 'gray');
  kv(ctx, 'state dir', s.paths.dir, 'gray');
  console.log('');
  console.log(`  ${c(ctx, 'gray', 'Kill switch:')} ${c(ctx, 'cyan', 'purpclaw browse policy kill on --reason "<why>"')}`);
  console.log(`  ${c(ctx, 'gray', 'Open a private host:')} ${c(ctx, 'cyan', 'purpclaw browse policy allow 127.0.0.1')}`);
  console.log(`  ${c(ctx, 'gray', 'Panic button:')} ${c(ctx, 'cyan', 'purpclaw browse stop')}\n`);
}

function runPolicy(positional, flags, ctx, wantJson) {
  if (!BROWSE) {
    return usageError(ctx, wantJson, 'browse policy unavailable: ' + (BROWSE_ERROR || 'unknown load error'),
      'policy unavailable — the control plane could not be loaded, so it cannot be shown or edited');
  }
  const action = (positional[0] || 'show').toLowerCase();

  if (action === 'show' || action === 'status' || action === 'list') {
    showPolicy(ctx, wantJson);
    return;
  }

  if (action === 'allow' || action === 'deny') {
    const target = positional[1];
    if (!target) return usageError(ctx, wantJson, `policy ${action} <host> requires a host`, POLICY_USAGE);
    const r = action === 'allow' ? BROWSE.allowHost(target) : BROWSE.denyHost(target);
    if (wantJson) { console.log(JSON.stringify({ ok: true, action, host: r.host, allowHosts: r.allowHosts, denyHosts: r.denyHosts }, null, 2)); return; }
    ctx.banner();
    ctx.sectionHead(action === 'allow' ? '  HOST ALLOWED' : '  HOST DENIED');
    kv(ctx, 'host', r.host, action === 'allow' ? 'green' : 'red');
    kv(ctx, 'allowHosts', list(ctx, r.allowHosts, '(none)'), 'green');
    kv(ctx, 'denyHosts', list(ctx, r.denyHosts, '(none)'), 'red');
    console.log('');
    return;
  }

  if (action === 'kill') {
    const raw = (positional[1] || 'on').toLowerCase();
    if (!['on', 'off'].includes(raw)) {
      return usageError(ctx, wantJson, `policy kill takes 'on' or 'off', got '${raw}'`, POLICY_USAGE);
    }
    const reason = typeof flags.reason === 'string' ? flags.reason : null;
    const ks = BROWSE.setKillSwitch(raw === 'on', reason, { engagedBy: 'cli' });
    if (wantJson) { console.log(JSON.stringify({ ok: true, killSwitch: ks }, null, 2)); return; }
    ctx.banner();
    ctx.sectionHead('  KILL SWITCH');
    kv(ctx, 'state', ks.on ? 'ON' : 'off', ks.on ? 'red' : 'green');
    kv(ctx, 'reason', ks.reason || '(none)', 'gray');
    if (ks.engagedAt) kv(ctx, 'engaged', `${ks.engagedAt}${ks.engagedBy ? ' by ' + ks.engagedBy : ''}`, 'gray');
    console.log('');
    if (ks.on) console.log(`  ${c(ctx, 'gray', 'Every browse call is refused until:')} ${c(ctx, 'cyan', 'purpclaw browse policy kill off')}\n`);
    else console.log(`  ${c(ctx, 'gray', 'Browsing is live again. Host rules and egress policy still apply.')}\n`);
    return;
  }

  if (action === 'budget') {
    const sub = (positional[1] || 'show').toLowerCase();
    if (sub === 'show') { showPolicy(ctx, wantJson); return; }
    if (sub === 'reset') {
      const st = BROWSE.resetBudget('cli reset');
      if (wantJson) { console.log(JSON.stringify({ ok: true, budget: st }, null, 2)); return; }
      ctx.banner(); ctx.sectionHead('  BUDGET RESET');
      kv(ctx, 'window', st.windowStartedAt ? new Date(st.windowStartedAt).toISOString() : 'now', 'gray');
      kv(ctx, 'calls', st.calls, 'green');
      kv(ctx, 'hosts', st.hostCount, 'green');
      console.log('');
      return;
    }
    const nums = positional.slice(1).map(Number);
    if (!nums.length || nums.some(n => !Number.isFinite(n))) {
      return usageError(ctx, wantJson, 'policy budget needs numbers: <calls> [hosts] [windowMs]', POLICY_USAGE);
    }
    const next = BROWSE.setBudget({
      maxCalls: Math.max(0, nums[0]),
      maxHosts: Math.max(0, nums.length > 1 ? nums[1] : 0),
      maxMs: nums.length > 2 ? Math.max(1000, nums[2]) : undefined,
    });
    if (wantJson) { console.log(JSON.stringify({ ok: true, budget: next }, null, 2)); return; }
    ctx.banner(); ctx.sectionHead('  BUDGET SET');
    kv(ctx, 'enabled', next.enabled, next.enabled ? 'yellow' : 'gray');
    kv(ctx, 'maxCalls', next.maxCalls, 'cyan');
    kv(ctx, 'maxHosts', next.maxHosts, 'cyan');
    kv(ctx, 'window', next.maxMs + 'ms', 'cyan');
    console.log('');
    if (!next.enabled) console.log(`  ${c(ctx, 'gray', 'Cap disabled — browsing is unbounded again.')}\n`);
    return;
  }

  if (action === 'audit' || action === 'log') {
    const n = Number(positional[1]);
    const rows = BROWSE.auditTrail({
      limit: Number.isFinite(n) && n > 0 ? Math.floor(n) : 20,
      ...(typeof flags.decision === 'string' ? { decision: flags.decision } : {}),
      ...(typeof flags.host === 'string' ? { host: flags.host } : {}),
      ...(typeof flags.tool === 'string' ? { tool: flags.tool } : {}),
    });
    if (wantJson) { console.log(JSON.stringify({ ok: true, count: rows.length, entries: rows }, null, 2)); return; }
    ctx.banner();
    ctx.sectionHead('  BROWSE DECISION TRAIL');
    if (!rows.length) { console.log(`  ${c(ctx, 'gray', 'no decisions recorded yet')}\n`); return; }
    for (const r of rows) {
      const tone = r.decision === 'DENY' ? 'red' : r.decision === 'ASK' ? 'yellow' : 'green';
      console.log(`  ${c(ctx, tone, String(r.decision || '?').padEnd(5))} ${c(ctx, 'gray', String(r.ts || '').slice(11, 19))} ${c(ctx, 'gray', String(r.code || '').padEnd(20))} ${r.host || '-'}`);
      console.log(`        ${c(ctx, 'gray', String(r.reason || '').slice(0, 150))}`);
    }
    console.log('');
    return;
  }

  return usageError(ctx, wantJson, `unknown policy action '${action}'`, POLICY_USAGE);
}

// ── control verb: status ───────────────────────────────────────────────────

/**
 * Operator-facing status. Local truth FIRST, then the live browser if the API
 * answers. The order matters: when the service is down — the moment status is
 * most worth running — the operator still gets the kill switch, the session
 * handle and the policy, and the tabs failure is reported as a failure rather
 * than being the whole output.
 */
async function runStatus(flags, ctx, wantJson) {
  const ks = BROWSE && BROWSE.killSwitch ? BROWSE.killSwitch() : { on: false, reason: null };
  const sess = liveSession() || { browserId: null };
  const b = (BROWSE && BROWSE.budget) ? BROWSE.budgetState() : null;
  const p = (BROWSE && BROWSE.load) ? BROWSE.load() : null;

  // Affinity: if the operator pinned a handle, report whether it is still live.
  // A mismatch here is the early warning that their next call will be refused.
  const pinned = (flags.browserId && String(flags.browserId).trim()) || null;
  let affinity = null;
  if (BROWSE && typeof BROWSE.affinity === 'function') {
    try { affinity = BROWSE.affinity(pinned); } catch { affinity = null; }
  }

  let api = { reachable: false, error: null, tabs: null };
  try {
    const r = await toolCall(ctx, 'browser_tabs', {});
    api.reachable = true;
    api.tabs = textFromToolResponse(r);
  } catch (e) {
    api.error = (e && e.message) || String(e);
  }

  if (wantJson) {
    console.log(JSON.stringify({
      ok: true,
      killSwitch: ks,
      session: sess,
      affinity,
      budget: b,
      policy: p ? { profile: p.profile, allowHosts: p.allowHosts, denyHosts: p.denyHosts, schemes: p.schemes } : null,
      api: { reachable: api.reachable, error: api.error, tabs: api.tabs },
    }, null, 2));
    return;
  }

  ctx.banner();
  ctx.sectionHead('  BROWSE STATUS');
  kv(ctx, 'kill switch', ks.on ? ('ON — ' + (ks.reason || 'no reason')) : 'off', ks.on ? 'red' : 'green');
  kv(ctx, 'browserId', sess.browserId, 'cyan');
  kv(ctx, '  minted', sess.mintedAt || 'unknown', 'gray');
  kv(ctx, '  last active', sess.lastActiveAt || 'never', 'gray');
  if (pinned) {
    const tone = affinity && affinity.affinity === 'MATCH' ? 'green' : 'red';
    kv(ctx, 'pinned handle', `${pinned} → ${affinity ? affinity.affinity : 'unknown'}`, tone);
    if (affinity && affinity.affinity === 'MISMATCH') {
      console.log(`    ${c(ctx, 'red', affinity.hint)}`);
    }
  }
  if (b) {
    kv(ctx, 'budget', b.enabled ? `${b.calls} call(s) / ${b.hostCount} host(s) used` : 'disabled', b.enabled ? 'yellow' : 'gray');
  }
  kv(ctx, 'api', api.reachable ? `reachable on port ${ctx.PORTS.api || 7780}` : ('UNREACHABLE — ' + api.error), api.reachable ? 'green' : 'red');
  if (api.reachable) {
    console.log('');
    console.log(`  ${c(ctx, 'gray', 'TABS')}`);
    console.log(`  ${String(api.tabs).split('\n').map(l => '  ' + l).join('\n')}`);
  } else {
    console.log('');
    console.log(`  ${c(ctx, 'gray', 'Local policy state above is authoritative — it is read from disk, not from the service.')}`);
    console.log(`  ${c(ctx, 'gray', 'Start the stack with:')} ${c(ctx, 'cyan', 'purpclaw start')}`);
  }
  console.log('');
}

// ── control verb: stop ─────────────────────────────────────────────────────

/**
 * The panic button. Two effects, in this order, both on local disk:
 *
 *   1. rotate the session id, so every handle any agent is still holding
 *      becomes stale and its next call is refused rather than landing on
 *      whatever page is now in front of it;
 *   2. engage the kill switch, which denies every browse call in EVERY process
 *      that consults the policy — CLI, HTTP, MCP, subagents — until an
 *      operator releases it by hand.
 *
 * Rotation first is deliberate: rotating while the switch is already on would
 * change nothing anyone can observe, and engaging first would leave a window
 * where handles are still nominally live.
 *
 * This deliberately does NOT try to reach the API service. A stop control that
 * depends on the thing being stopped cannot stop a wedged thing.
 */
function runStop(flags, ctx, wantJson) {
  if (!BROWSE) {
    return usageError(ctx, wantJson, 'browse stop unavailable: ' + (BROWSE_ERROR || 'unknown load error'),
      'cannot stop browse — the control plane could not be loaded, so no switch could be engaged');
  }

  const release = flags.off === true || flags.release === true;
  const reason = typeof flags.reason === 'string' && flags.reason.trim()
    ? flags.reason.trim()
    : (release ? 'released by operator' : 'engage requested with no reason given');

  const before = liveSession() || { browserId: null };
  let rotated = null;
  if (!release) {
    // setSession() is the documented rotate: it invalidates outstanding
    // handles, which is exactly what a stop is for. A fresh id is minted here
    // because the policy module keeps its own minter private.
    rotated = BROWSE.setSession(crypto.randomUUID(), { rotatedFrom: before.browserId });
  }
  const ks = BROWSE.setKillSwitch(!release, reason, { engagedBy: 'cli' });
  const after = liveSession() || { browserId: null };

  if (wantJson) {
    console.log(JSON.stringify({
      ok: true,
      stopped: !release,
      killSwitch: ks,
      rotatedFrom: rotated ? before.browserId : null,
      session: after,
      note: release
        ? 'kill switch released; host rules and egress policy still apply'
        : 'browse is halted: kill switch engaged and session rotated; every outstanding browser handle is now stale',
    }, null, 2));
    return;
  }

  ctx.banner();
  ctx.sectionHead(release ? '  BROWSE RESUMED' : '  BROWSE STOPPED');
  if (release) {
    kv(ctx, 'kill switch', 'off', 'green');
    console.log(`  ${c(ctx, 'gray', 'Browsing is live again. Host rules, deny lists and egress policy all still apply.')}`);
  } else {
    kv(ctx, 'kill switch', 'ON — ' + (ks.reason || ''), 'red');
    kv(ctx, 'engaged', `${ks.engagedAt}${ks.engagedBy ? ' by ' + ks.engagedBy : ''}`, 'gray');
    kv(ctx, 'old handle', before.browserId || '(none)', 'gray');
    kv(ctx, 'new handle', after.browserId || '(none)', 'cyan');
    console.log('');
    console.log(`  ${c(ctx, 'gray', 'Every browse call is now refused in every process that consults the policy.')}`);
    console.log(`  ${c(ctx, 'gray', 'Every outstanding browser handle is stale and will be refused.')}`);
    console.log(`  ${c(ctx, 'gray', 'Resume with:')} ${c(ctx, 'cyan', 'purpclaw browse policy kill off')}`);
  }
  console.log('');
}

// ── usage / help ───────────────────────────────────────────────────────────

const HELP = [
  ['open <url>  |  goto <url>', 'navigate the browser (policy-gated)'],
  ['content  |  read', 'read the current page as text'],
  ['click <target>', 'click text or a CSS selector'],
  ['type <text> [--submit]', 'type into the first visible input'],
  ['screenshot', 'capture a PNG'],
  ['tabs', 'list tabs in the live browser'],
  ['smoke [url]', 'open then read, as a liveness check'],
  ['status', 'kill switch, session handle, budget, API reachability'],
  ['policy [show]', 'show the effective browse policy'],
  ['policy allow|deny <host>', 'edit the host lists'],
  ['policy kill [on|off] [--reason <t>]', 'engage or release the panic button'],
  ['policy budget <calls> [hosts] [ms]', 'cap browsing per window'],
  ['policy audit [n]', 'read the decision trail'],
  ['stop [--reason <t>]', 'halt browsing: kill switch + session rotation'],
];

function printHelp(ctx) {
  ctx.banner();
  ctx.sectionHead('  BROWSE');
  for (const [usage, desc] of HELP) {
    console.log(`  ${c(ctx, 'cyan', ('purpclaw browse ' + usage).padEnd(52))} ${c(ctx, 'gray', desc)}`);
  }
  console.log('');
  console.log(`  ${c(ctx, 'gray', 'Flags:')} --json  --browser-id <id>  --profile <name>  --reason <text>`);
  console.log(`  ${c(ctx, 'gray', 'A typed command is operator-initiated: it clears an ASK, never a DENY.')}`);
  console.log(`  ${c(ctx, 'gray', 'The kill switch, deny lists and private-egress refusal still apply to you.')}\n`);
}

/**
 * @param {object} ctx
 * @param {boolean} wantJson
 * @param {string} message what was wrong
 * @param {Array} [detail] per-subcommand usage
 */
function usageError(ctx, wantJson, message, detail) {
  if (wantJson) {
    console.log(JSON.stringify({ ok: false, error: message, usage: detail || null }, null, 2));
  } else {
    const { col, C } = ctx;
    console.error('');
    console.error(`  ${col(C.red, 'x')} ${message}`);
    if (detail && detail.length) {
      for (const [u, d] of detail) console.error(`      ${col(C.cyan, u.padEnd(50))} ${col(C.gray, d)}`);
    }
    console.error('');
  }
  process.exitCode = EXIT_USAGE;
  return null;
}

// ── entry point ────────────────────────────────────────────────────────────

/**
 * Map a drive verb onto its tool and the URL (if any) the policy gate must vet.
 * Kept as data so the gate and the wire can never disagree about which tool a
 * verb actually calls.
 */
const DRIVE = {
  open:     { tool: 'browser_open',         url: (p) => p[0] || null,            label: 'open' },
  goto:     { tool: 'browser_open',         url: (p) => p[0] || null,            label: 'goto' },
  content:  { tool: 'browser_get_content',  url: () => null,                     label: 'read content' },
  read:     { tool: 'browser_get_content',  url: () => null,                     label: 'read content' },
  screenshot:{ tool: 'browser_screenshot',   url: () => null,                     label: 'screenshot' },
  click:    { tool: 'browser_click',        url: () => null,                     label: 'click' },
  type:     { tool: 'browser_type',         url: () => null,                     label: 'type' },
  tabs:     { tool: 'browser_tabs',         url: () => null,                     label: 'list tabs' },
};

function driveArgs(sub, positional, flags) {
  switch (sub) {
    case 'open':
    case 'goto':     return { url: positional[0] };
    case 'content':
    case 'read':     return { max_length: 5000 };
    case 'screenshot':return {};
    case 'click':    return { target: positional[0] };
    // positional only — flags were already separated out, so --json/--submit
    // can no longer be typed into the page.
    case 'type':     return { text: positional.join(' '), submit: flags.submit === true };
    case 'tabs':     return {};
    default:         return {};
  }
}

async function run(args, ctx) {
  const wantJson = args.includes('--json');
  const { positional, flags } = parseFlags(args);
  // The subcommand is the first positional; every handler below takes the
  // positionals that FOLLOW it, so it is consumed here exactly once.
  const sub = String(positional[0] || '').toLowerCase();
  const rest = positional.slice(1);

  // ── control verbs: local disk only, never the wire ──
  if (sub === 'policy') { runPolicy(rest, flags, ctx, wantJson); return; }
  if (sub === 'start' || sub === 'resume' || sub === 'release') { runStop({ ...flags, off: true, release: true }, ctx, wantJson); return; }
  if (sub === 'stop' || sub === 'halt') { runStop(flags, ctx, wantJson); return; }
  if (sub === 'status') { await runStatus(flags, ctx, wantJson); return; }
  if (sub === 'smoke') { await runSmoke(rest, flags, ctx, wantJson); return; }

  const drive = DRIVE[sub];
  if (!drive) { printHelp(ctx); return; }

  // ── drive verbs: gate, then wire ──
  const spec = driveArgs(sub, rest, flags);
  const url = drive.url(rest);

  if ((sub === 'open' || sub === 'goto') && !url) {
    return usageError(ctx, wantJson, 'browse ' + sub + ' requires a URL', HELP);
  }
  if (sub === 'click' && !spec.target) {
    return usageError(ctx, wantJson, 'browse click requires target text or a selector', HELP);
  }
  if (sub === 'type' && !spec.text) {
    return usageError(ctx, wantJson, 'browse type requires text', HELP);
  }

  const g = gate(drive.tool, url, flags);
  if (!g.ok) return emitRefusal(g, ctx, wantJson, drive.label);

  let result;
  try {
    result = await toolCall(ctx, drive.tool, spec);
  } catch (e) {
    const msg = (e && e.message) || String(e);
    if (wantJson) {
      console.log(JSON.stringify({ ok: false, error: msg, tool: drive.tool, url: url || null, wire: 'api' }, null, 2));
    } else {
      console.error('');
      console.error(`  ${c(ctx, 'red', 'x')} browse ${drive.label} failed: ${msg}`);
      console.error(`    ${c(ctx, 'gray', 'The policy gate ALLOWED this call — the failure is the wire, not the gate.')}`);
      console.error(`    ${c(ctx, 'gray', 'Check the stack with:')} ${c(ctx, 'cyan', 'purpclaw status')}`);
      console.error('');
    }
    process.exitCode = EXIT_FAIL;
    return null;
  }

  // The call landed, so stamp the session it ran under. Best-effort: a
  // read-only disk must not turn a successful navigation into a failure.
  try { if (BROWSE && typeof BROWSE.touchSession === 'function') BROWSE.touchSession({ lastUrl: url || null }); }
  catch { /* not fatal — the receipt and audit trail are the real record */ }

  if (wantJson) {
    console.log(JSON.stringify({
      ok: true,
      tool: drive.tool,
      url: url || null,
      browserId: g.browserId || null,
      allowedBy: g.code,
      result: result.body || result,
    }, null, 2));
    return result;
  }

  ctx.banner();
  ctx.sectionHead('  BROWSER RESULT');
  console.log(textFromToolResponse(result));
  if (g.browserId) {
    console.log('');
    console.log(`  ${c(ctx, 'gray', 'browserId')} ${c(ctx, 'cyan', g.browserId)} ${c(ctx, 'gray', `· allowed by ${g.code}`)}`);
  }
  console.log('');
  process.exitCode = EXIT_OK;
  return result;
}

/** Smoke: open then read. Bounded, and honest about which half failed. */
async function runSmoke(positional, flags, ctx, wantJson) {
  const url = positional[0] || SMOKE_DEFAULT_URL;
  const out = { ok: true, url, steps: [] };

  const gOpen = gate('browser_open', url, flags);
  if (!gOpen.ok) { emitRefusal(gOpen, ctx, wantJson, 'smoke open'); return out; }

  let opened, content;
  try {
    opened = await toolCall(ctx, 'browser_open', { url });
    out.steps.push({ step: 'open', ok: true, allowedBy: gOpen.code });
  } catch (e) {
    out.ok = false;
    out.steps.push({ step: 'open', ok: false, error: (e && e.message) || String(e) });
  }

  if (out.ok) {
    const gRead = gate('browser_get_content', null, flags);
    if (!gRead.ok) {
      out.ok = false;
      out.steps.push({ step: 'content', ok: false, refused: true, code: gRead.code, reason: gRead.reason });
    } else {
      try {
        content = await toolCall(ctx, 'browser_get_content', { max_length: 1200 });
        out.steps.push({ step: 'content', ok: true, allowedBy: gRead.code });
      } catch (e) {
        out.ok = false;
        out.steps.push({ step: 'content', ok: false, error: (e && e.message) || String(e) });
      }
    }
  }

  try { if (BROWSE && typeof BROWSE.touchSession === 'function') BROWSE.touchSession({ lastUrl: url }); } catch { /* best effort */ }

  if (wantJson) {
    console.log(JSON.stringify({ ...out, browserId: gOpen.browserId || null, text: content ? textFromToolResponse(content) : null }, null, 2));
    if (!out.ok) process.exitCode = out.steps.some(s => s.refused) ? EXIT_REFUSED : EXIT_FAIL;
    return out;
  }

  ctx.banner();
  ctx.sectionHead('  BROWSE SMOKE');
  kv(ctx, 'target', url, 'cyan');
  for (const s of out.steps) {
    const mark = s.ok ? c(ctx, 'green', 'ok') : c(ctx, 'red', 'x');
    const detail = s.ok ? (s.allowedBy || '') : (s.refused ? `[${s.code}] ${s.reason}` : s.error);
    console.log(`  ${mark}  ${c(ctx, 'white', s.step.padEnd(10))} ${c(ctx, 'gray', String(detail || '').slice(0, 120))}`);
  }
  if (content) {
    console.log('');
    console.log(`  ${c(ctx, 'gray', 'READ BACK')}`);
    console.log(`  ${String(textFromToolResponse(content)).split('\n').slice(0, 20).map(l => '  ' + l).join('\n')}`);
  }
  console.log('');
  if (!out.ok) process.exitCode = out.steps.some(s => s.refused) ? EXIT_REFUSED : EXIT_FAIL;
  return out;
}

module.exports = { run };

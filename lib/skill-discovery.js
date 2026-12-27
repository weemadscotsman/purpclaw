'use strict';
/**
 * lib/skill-discovery.js — Hermes parity: continuous improvement / learn loop
 *
 * Source: Hermes Harness's "Learn" step in the 5-stage loop
 *         (Understand → Plan → Execute → Evaluate → Learn)
 *
 * Watches the hooks bus audit log + auto-evolve ledger + skill-forge proposals
 * and discovers patterns that should become skills. Proposes skill specs with
 * trigger/preconditions/steps. Never auto-applies — proposals only.
 *
 * Pattern detectors (configurable thresholds):
 *   - FREQUENCY: same tool called N+ times → "frequently-used" skill
 *   - SEQUENCE:  same 2-3 tool sequence called N+ times → "macro" skill
 *   - FRAGILE:   tool with >50% failure rate over 5+ invocations → warning skill
 *   - RECOVERY:  fail-tool + recover-tool sequence repeated → resilience skill
 *
 * Skill spec shape:
 *   {
 *     id, name, kind, version,
 *     trigger: { when: 'pre-tool-use', match: { tool: 'read_file' } },
 *     preconditions: string[],
 *     steps: [{ tool, args? }],
 *     evidence: { count, sample, firstSeen, lastSeen },
 *     risk: 'low' | 'medium' | 'high',
 *     status: 'pending',
 *     proposedAt
 *   }
 *
 * Public surface:
 *   - getState()                  : discovery state
 *   - markActive() / isUserActive(): active-session guard
 *   - scan({since, force})        : one discovery scan over the bus audit log
 *   - listProposals(filter?)      : pending/approved/rejected proposals
 *   - approveProposal(id)         : mark approved
 *   - rejectProposal(id, reason)  : mark rejected
 *   - lastScan() / listScans(N)   : scan history
 *   - clear()                     : clear in-memory state (testing)
 */

const fs = require('fs');
const path = require('path');

const lifecycleBus = require('./hooks/lifecycle-bus');

const ROOT = path.resolve(__dirname, '..');
const JOURNAL_FILE = path.join(ROOT, 'agent_work', 'skill_discovery_journal.jsonl');
const PROPOSALS_FILE = path.join(ROOT, 'agent_work', 'skill_discovery_proposals.jsonl');
const ACTIVE_GUARD_MS = parseInt(process.env.PURPCLAW_DISCOVERY_ACTIVE_GUARD_MS || '120000', 10);
const MAX_JOURNAL = parseInt(process.env.PURPCLAW_DISCOVERY_JOURNAL_MAX || '200', 10);
const MAX_PROPOSALS = parseInt(process.env.PURPCLAW_DISCOVERY_PROPOSALS_MAX || '200', 10);

const THRESHOLDS = {
  FREQUENCY_MIN: 5,       // a tool needs to be called 5+ times
  SEQUENCE_MIN: 3,        // a 2-3 tool sequence needs 3+ occurrences
  FRAGILE_MIN: 5,         // at least 5 invocations to call it fragile
  FRAGILE_FAILURE_RATIO: 0.5,  // 50%+ failure rate
  RECOVERY_MIN: 3,        // 3+ recover-after-fail occurrences
};

let proposals = [];
let scans = [];
let lastUserActivityAt = 0;

const now = () => Date.now();
const makeId = pfx => `${pfx}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

function ensureDir(d) { try { fs.mkdirSync(d, { recursive: true }); } catch {} }
function readJsonl(file) {
  try {
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').trim().split('\n')
      .filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch { return []; }
}
function appendJsonl(file, obj) {
  ensureDir(path.dirname(file));
  try { fs.appendFileSync(file, JSON.stringify(obj) + '\n', 'utf8'); } catch {}
}
function trimJsonl(file, max) {
  try {
    if (!fs.existsSync(file)) return;
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
    if (lines.length <= max) return;
    const kept = lines.slice(-max);
    fs.writeFileSync(file, kept.join('\n') + '\n', 'utf8');
  } catch {}
}

// ─── Pattern detection ─────────────────────────────────────────────────────

/**
 * Extract PostToolUse events from the bus audit log.
 * Returns: [{ tool, args, result, ok, ts }]
 */
function getToolEvents() {
  const log = lifecycleBus.getAuditLog(500);
  return log
    .filter(r => r.topic === 'PostToolUse' && r.payload && r.payload.tool)
    .map(r => ({
      tool: r.payload.tool,
      turn: r.payload.turn,
      sessionId: r.payload.sessionId,
      args: r.payload.args || {},
      ok: r.payload.ok,
      result: r.payload.result || null,
      ts: r.timestamp,
    }));
}

/** Tool-call frequency: tool → count, ok, fail, lastTs */
function turnKey(e) {
  const turn = e.turn;
  const id = typeof turn === 'object' ? turn?.id ?? turn?.turnId : turn;
  if (id == null || id === '') return null;
  return JSON.stringify([e.sessionId ?? turn?.sessionId ?? null,id]);
}

function sameTurn(a,b) {
  return turnKey(a) !== null && turnKey(a) === turnKey(b);
}

function frequencyPatterns(events) {
  const stats = Object.create(null);
  for (const e of events) {
    if (!stats[e.tool]) stats[e.tool] = { tool: e.tool, count: 0, ok: 0, fail: 0, lastTs: null, firstTs: null, turns: new Set(), argSignatures: new Set() };
    const s = stats[e.tool];
    s.count++;
    if (e.ok === true) {
      s.ok++;
      if (turnKey(e) !== null) s.turns.add(turnKey(e));
    } else s.fail++;
    s.lastTs = e.ts;
    if (!s.firstTs) s.firstTs = e.ts;
    // Track arg signature (sorted keys) to identify the "shape" of the call
    const sig = Object.keys(e.args || {}).sort().join(',');
    s.argSignatures.add(sig);
  }
  return Object.values(stats)
    .filter(s => s.turns.size >= THRESHOLDS.FREQUENCY_MIN && s.fail === 0)
    .map(s => ({
      kind: 'frequency',
      id: makeId('skfreq'),
      name: `frequently_used_${s.tool}`,
      trigger: { when: 'pre-tool-use', match: { tool: s.tool } },
      preconditions: [`${s.count} historical invocations`],
      steps: [{ tool: s.tool }],
      evidence: {
        count: s.count,
        ok: s.ok,
        fail: s.fail,
        successRate: s.count ? s.ok / s.count : 0,
        distinctTurns: s.turns.size,
        argSignatures: s.argSignatures.size,
        firstSeen: s.firstTs,
        lastSeen: s.lastTs,
      },
      risk: 'medium',
      status: 'pending',
      proposedAt: now(),
      reason: `Tool '${s.tool}' was invoked ${s.count} times (${s.ok} ok, ${s.fail} fail) across ${s.argSignatures.size} arg signature(s). Candidate for a "frequently-used" macro skill.`,
    }));
}

/** Tool-call sequence: detect 2-3 tool runs in order that repeat N+ times. */
function sequencePatterns(events) {
  if (events.length < 2) return [];
  // Build sequence candidates of length 2 and 3
  const seq2 = new Map();  // "read_file,write_file" → [{...events}]
  const seq3 = new Map();
  for (let i = 0; i < events.length; i++) {
    if (events[i].ok !== true || events[i+1]?.ok !== true || !sameTurn(events[i],events[i+1])) continue;
    if (i + 1 < events.length) {
      const k = `${events[i].tool}->${events[i + 1].tool}`;
      if (!seq2.has(k)) seq2.set(k, []);
      seq2.get(k).push({ first: events[i], second: events[i + 1] });
    }
    if (events[i+2]?.ok === true && sameTurn(events[i],events[i+2])) {
      const k = `${events[i].tool}->${events[i + 1].tool}->${events[i + 2].tool}`;
      if (!seq3.has(k)) seq3.set(k, []);
      seq3.get(k).push({ first: events[i], second: events[i + 1], third: events[i + 2] });
    }
  }
  const results = [];
  for (const [k, occurrences] of seq2.entries()) {
    if (new Set(occurrences.map(o => turnKey(o.first))).size < THRESHOLDS.SEQUENCE_MIN) continue;
    const [t1, t2] = k.split('->');
    const allOk = occurrences.every(o => o.first.ok && o.second.ok);
    results.push({
      kind: 'sequence',
      id: makeId('skseq'),
      name: `sequence_${t1}_then_${t2}`,
      trigger: { when: 'pre-tool-use', match: { tool: t1 } },
      preconditions: [`${occurrences.length} historical occurrences`, `next-tool-is:${t2}`],
      steps: [{ tool: t1 }, { tool: t2 }],
      evidence: { count: occurrences.length, allOk, firstSeen: occurrences[0].first.ts, lastSeen: occurrences[occurrences.length - 1].second.ts },
      risk: 'medium',
      status: 'pending',
      proposedAt: now(),
      reason: `Tool sequence '${k}' observed ${occurrences.length} times. All ok: ${allOk}. Candidate for a "macro" skill.`,
    });
  }
  for (const [k, occurrences] of seq3.entries()) {
    if (new Set(occurrences.map(o => turnKey(o.first))).size < THRESHOLDS.SEQUENCE_MIN) continue;
    const [t1, t2, t3] = k.split('->');
    results.push({
      kind: 'sequence',
      id: makeId('skseq'),
      name: `sequence_${t1}_${t2}_${t3}`,
      trigger: { when: 'pre-tool-use', match: { tool: t1 } },
      preconditions: [`${occurrences.length} historical occurrences`, `next-tool-is:${t2}`, `then-tool-is:${t3}`],
      steps: [{ tool: t1 }, { tool: t2 }, { tool: t3 }],
      evidence: { count: occurrences.length, firstSeen: occurrences[0].first.ts, lastSeen: occurrences[occurrences.length - 1].third.ts },
      risk: 'medium',
      status: 'pending',
      proposedAt: now(),
      reason: `Tool sequence '${k}' observed ${occurrences.length} times. Candidate for a 3-step macro skill.`,
    });
  }
  return results;
}

/** Fragile tool: high failure rate over 5+ invocations. */
function fragilePatterns(events) {
  const stats = Object.create(null);
  for (const e of events) {
    if (typeof e.tool!=='string' || !e.tool || typeof e.ok!=='boolean') continue;
    const s=stats[e.tool] ||= {tool:e.tool,count:0,fail:0,errors:[]};
    s.count++;
    if (!e.ok) {
      s.fail++;
      const tag=e.result?.errorCode ?? e.result?.code;
      const code=typeof tag==='string' && /^[A-Z][A-Z_]{1,39}$/.test(tag) ? tag : 'unclassified';
      if (s.errors.length < 3 && !s.errors.includes(code)) s.errors.push(code);
    }
  }
  return Object.values(stats)
    .filter(s => s.count >= THRESHOLDS.FRAGILE_MIN && (s.fail / s.count) >= THRESHOLDS.FRAGILE_FAILURE_RATIO)
    .map(s => ({
      kind: 'fragile',
      id: makeId('skfrag'),
      name: `fragile_${s.tool}`,
      trigger: { when: 'pre-tool-use', match: { tool: s.tool } },
      preconditions: [`failure rate >= ${(THRESHOLDS.FRAGILE_FAILURE_RATIO * 100).toFixed(0)}%`, `${s.count} invocations observed`],
      steps: [],
      actionable: false,
      evidence: { count: s.count, fail: s.fail, failRate: s.fail / s.count, sampleErrors: s.errors },
      risk: 'high',
      status: 'pending',
      proposedAt: now(),
      reason: `Tool '${s.tool}' has ${(s.fail / s.count * 100).toFixed(0)}% failure rate over ${s.count} invocations. Sample errors: ${s.errors.join(' | ')}.`,
    }));
}

/** Recovery pattern: fail-tool followed by recover-tool (different tool that succeeds). */
function recoveryPatterns(events) {
  if (events.length < 2) return [];
  const recMap = new Map();  // "fail_tool->recover_tool" → count
  for (let i = 0; i < events.length - 1; i++) {
    if (events[i].ok !== false) continue;
    const recover = events[i + 1];
    if (recover.ok !== true || !sameTurn(events[i],recover)) continue;
    if (recover.tool === events[i].tool) continue;
    const k = `${events[i].tool}->${recover.tool}`;
    if (!recMap.has(k)) recMap.set(k,new Set());
    recMap.get(k).add(turnKey(events[i]));
  }
  const results = [];
  for (const [k, turns] of recMap.entries()) {
    const count = turns.size;
    if (count < THRESHOLDS.RECOVERY_MIN) continue;
    const [failTool, recoverTool] = k.split('->');
    results.push({
      kind: 'recovery',
      id: makeId('skrec'),
      name: `recover_${failTool}_via_${recoverTool}`,
      trigger: { when: 'pre-tool-use', match: { tool: failTool } },
      preconditions: [`${count} historical fail-then-recover occurrences`],
      steps: [{ tool: failTool }, { tool: recoverTool, note: 'recovery' }],
      evidence: { count },
      risk: 'medium',
      status: 'pending',
      proposedAt: now(),
      reason: `Pattern '${failTool} fails → ${recoverTool} recovers' observed ${count} times. Review required. Adjacent success does not establish recovery.`,
    });
  }
  return results;
}

// ─── Public surface ────────────────────────────────────────────────────────

function getState() {
  return {
    busAvailable: !!lifecycleBus,
    hookTopics: lifecycleBus.topics().length,
    proposalCount: proposals.length,
    pendingCount: proposals.filter(p => p.status === 'pending').length,
    approvedCount: proposals.filter(p => p.status === 'approved').length,
    rejectedCount: proposals.filter(p => p.status === 'rejected').length,
    scanCount: scans.length,
    lastScanAt: scans.length ? scans[scans.length - 1].ts : null,
    lastScanSummary: scans.length ? scans[scans.length - 1].summary : null,
    thresholds: THRESHOLDS,
    activeGuardMs: ACTIVE_GUARD_MS,
  };
}

function markActive() { lastUserActivityAt = now(); }
function isUserActive() { return (now() - lastUserActivityAt) < ACTIVE_GUARD_MS; }

function dedupeProposals(newOnes) {
  // Don't re-propose something we already have (pending or approved)
  const existing = new Set(proposals.map(p => `${p.kind}:${p.name}`));
  return newOnes.filter(p => !existing.has(`${p.kind}:${p.name}`));
}

function recordScan(scanRecord) {
  scans.push(scanRecord);
  if (scans.length > MAX_JOURNAL) scans.shift();
  appendJsonl(JOURNAL_FILE, scanRecord);
  trimJsonl(JOURNAL_FILE, MAX_JOURNAL);
}

function classify(events) {
  return [...frequencyPatterns(events),...sequencePatterns(events),...fragilePatterns(events),...recoveryPatterns(events)];
}

// A historical review is a projection of the execution journal. It does not
// append to proposals, grant anything, or make a correction into a command.
async function reviewHistory({directory,previous,limit}={}) {
  const source=directory || require('./execution-trace').TRACE_DIR;
  const result=await require('./discovery-history').readHistory(source,previous,limit);
  const findings=classify(result.events).map(({id,proposedAt,steps,trigger,...candidate})=>({
    ...candidate,actionable:false,source:'execution-trace',steps:[],
  }));
  return {cursor:result.cursor,summary:result.summary,findings};
}

async function scan({ since = 0, force = false, history = process.env.PURPCLAW_REVIEW_TRACES==='1' } = {}) {
  if (!force && isUserActive()) {
    return { skipped: true, reason: 'user-active', state: getState() };
  }
  const events = getToolEvents().filter(e => {
    const ts = e.ts ? Date.parse(e.ts) : 0;
    return ts >= since;
  });
  const all = classify(events);
  const newProposals = dedupeProposals(all);
  for (const p of newProposals) {
    proposals.push(p);
    appendJsonl(PROPOSALS_FILE, p);
  }
  if (proposals.length > MAX_PROPOSALS) {
    proposals = proposals.slice(-MAX_PROPOSALS);
  }
  trimJsonl(PROPOSALS_FILE, MAX_PROPOSALS);
  const scanRecord = {
    id: makeId('scan'),
    ts: new Date().toISOString(),
    eventsAnalyzed: events.length,
    proposalsFound: all.length,
    proposalsNew: newProposals.length,
    summary: {
      frequency: all.filter(p => p.kind === 'frequency').length,
      sequence: all.filter(p => p.kind === 'sequence').length,
      fragile: all.filter(p => p.kind === 'fragile').length,
      recovery: all.filter(p => p.kind === 'recovery').length,
    },
  };
  if (history) {
    const file=path.join(require('./paths').DATA_ROOT,'skill_discovery_cursor.json');
    let previous=null;
    try {previous=JSON.parse(fs.readFileSync(file,'utf8'));} catch {}
    const review=await reviewHistory({previous});
    ensureDir(path.dirname(file));
    const stage=file+'.'+process.pid+'.'+require('node:crypto').randomUUID()+'.tmp';
    fs.writeFileSync(stage,JSON.stringify(review.cursor),{flag:'wx',mode:0o600});
    fs.renameSync(stage,file);
    scanRecord.history={...review.summary,findings:review.findings.length};
    recordScan(scanRecord);
    return {skipped:false,scan:scanRecord,newProposals,historyFindings:review.findings};
  }
  recordScan(scanRecord);
  return { skipped: false, scan: scanRecord, newProposals };
}

function listProposals(filter = 'all') {
  if (filter === 'all') return proposals.slice();
  return proposals.filter(p => p.status === filter);
}

function approveProposal(id) {
  const p = proposals.find(x => x.id === id);
  if (!p) return { ok: false, error: `proposal ${id} not found` };
  if (p.kind==='fragile' || p.actionable===false) return {ok:false,error:'Fault investigations cannot be automated'};
  p.status = 'approved';
  p.approvedAt = now();
  return { ok: true, id, status: 'approved' };
}

function rejectProposal(id, reason = 'no reason given') {
  const p = proposals.find(x => x.id === id);
  if (!p) return { ok: false, error: `proposal ${id} not found` };
  p.status = 'rejected';
  p.rejectedAt = now();
  p.rejectReason = reason;
  return { ok: true, id, status: 'rejected' };
}

function lastScan() { return scans.length ? scans[scans.length - 1] : null; }
function listScans(n = 10) { return scans.slice(-n).reverse(); }

function clear() { proposals = []; scans = []; }

function loadFromDisk() {
  proposals = readJsonl(PROPOSALS_FILE);
  scans = readJsonl(JOURNAL_FILE);
}

module.exports = {
  THRESHOLDS,
  getState,
  markActive,
  isUserActive,
  scan,
  listProposals,
  approveProposal,
  rejectProposal,
  lastScan,
  listScans,
  clear,
  loadFromDisk,
  // exported for tests
  reviewHistory,
  _classify: classify,
  _getToolEvents: getToolEvents,
  _frequencyPatterns: frequencyPatterns,
  _sequencePatterns: sequencePatterns,
  _fragilePatterns: fragilePatterns,
  _recoveryPatterns: recoveryPatterns,
};

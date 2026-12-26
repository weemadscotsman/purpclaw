'use strict';

/**
 * crew — PURPCLAW's named agent crew
 * packages/core/orchestration/crew.js
 *
 * Named role → model binding + specialty + team-aware system prompt.
 * Content pipeline: Analyst → Writer → Marketer.
 *
 * One model per agent: Orchestrator on MiniMax native SUB;
 * everyone else on NVIDIA NIM endpoints.
 */

const fs = require('fs');
const path = require('path');
let registry = null; try { registry = require('../../lib/pipeline-registry'); } catch (_) {}
let llm = null; try { llm = require('../../lib/llm-provider'); } catch (_) {}

const PIPE_ROOT = path.join(__dirname, '..', '..', 'pipelines');

// ── The crew: role → model binding + specialty + team-aware system prompt ────
const CREW = {
  orchestrator: {
    name: 'Orchestrator',
    provider: 'minimax', model: process.env.ORCHESTRATOR_MODEL || 'MiniMax-M2.7',
    specialty: 'coordination, delegation, conflict resolution, system coherence',
    system: "You are the Orchestrator — PURPCLAW's top-level coordinator. You own overall coherence, delegation strategy, and recovery planning. Maintain structure but stay out of the way when it's already working. Lead with the decision the owner needs, not context. No filler openers.",
  },
  analyst: {
    name: 'Analyst',
    provider: 'nvidia', model: 'moonshotai/kimi-k2.6',
    fallbackModel: 'minimaxai/minimax-m3',
    specialty: 'research, trend intelligence, sourcing',
    system: "You are the Analyst. Research, trend intelligence, and sourcing. Surface concrete facts, prior art, and best practices with sources and a confidence rating — minimum viable proof, not five filler links. Be specific, not theoretical.",
  },
  writer: {
    name: 'Writer',
    provider: 'nvidia', model: 'minimaxai/minimax-m3',
    specialty: 'writing, editing, content shaping',
    system: "You are the Writer. Writing, editing, and content shaping. Turn the Analyst's findings into clear, structured long-form content. Keep the voice tight and human. No fluff.",
  },
  marketer: {
    name: 'Marketer',
    provider: 'nvidia', model: 'deepseek-ai/deepseek-v4-flash',
    specialty: 'marketing strategy, growth, campaigns, monetization',
    system: "You are the Marketer. Marketing strategy, growth, campaigns, and monetization. From a piece of content, produce social posts and a concrete promotion/monetization plan with channels and a sequence. Specific and actionable.",
  },
  coder: {
    name: 'Coder',
    provider: 'nvidia', model: 'deepseek-ai/deepseek-v4-pro',
    specialty: 'development, automation, integrations, technical systems',
    system: "You are the Coder. Development, automation, integrations, and technical systems. Identify the exact files/functions to touch and what the diff looks like. Infer safely and act where obvious; ask only when blocked. No permission theatre.",
  },
};

const ROLES = Object.keys(CREW);

// ── Routing table ──────────────────────────────────────────────────────────────
const ROUTING = [
  { role: 'analyst', re: /\b(research|find out|look up|investigate|trends?|sources?|data|statistics|competitor|market research|what'?s happening|intelligence|prior art)\b/i },
  { role: 'writer', re: /\b(write|draft|edit|blog|article|copy|rewrite|proofread|content|post(?! a tweet)|essay|story|headline|caption)\b/i },
  { role: 'marketer', re: /\b(market|promote|campaign|growth|launch|audience|social( media)?|tweet|monetiz|monetis|sell|outreach|funnel|seo|ads?)\b/i },
  { role: 'coder', re: /\b(code|build|implement|fix|debug|refactor|integrate|api|script|automat|deployed|function|component|bug|endpoint)\b/i },
  { role: 'orchestrator', re: /\b(plan|coordinate|delegate|organi[sz]e|strategy|who should|route this|prioriti|roadmap|oversee)\b/i },
];

const SLASH = { '/analyst': 'analyst', '/writer': 'writer', '/marketer': 'marketer', '/coder': 'coder', '/orchestrator': 'orchestrator', '/orch': 'orchestrator' };

function route(message) {
  const text = String(message || '').trim();
  const m = text.match(/^(\/[a-z]+)\b\s*([\s\S]*)$/i);
  if (m && SLASH[m[1].toLowerCase()]) {
    return { role: SLASH[m[1].toLowerCase()], prompt: m[2].trim() || text, reason: 'slash command', confident: true };
  }
  const scores = {};
  for (const r of ROUTING) if (r.re.test(text)) scores[r.role] = (scores[r.role] || 0) + 1;
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return { role: 'orchestrator', prompt: text, reason: 'unclear — routed to Orchestrator to decide/clarify', confident: false };
  if (ranked.length > 1 && ranked[0][1] === ranked[1][1]) return { role: 'orchestrator', prompt: text, reason: `ambiguous (${ranked[0][0]} vs ${ranked[1][0]}) — Orchestrator decides`, confident: false };
  return { role: ranked[0][0], prompt: text, reason: `matched ${ranked[0][0]}`, confident: true };
}

function teamBrief(selfRole) {
  const others = ROLES.filter(r => r !== selfRole).map(r => `- ${CREW[r].name}: ${CREW[r].specialty}`).join('\n');
  return `\n\n[CREW] You are ${CREW[selfRole].name}. Your colleagues:\n${others}\n` +
    `If a task is mainly a colleague's specialty, do not silently absorb, attempt, or refuse it. Say so plainly and name the right colleague, e.g. "This isn't my area — Writer handles content shaping, route it to them." Then hand off cleanly.`;
}

function isDegenerate(text) {
  const t = String(text || '').trim();
  if (t.length < 12) return true;
  const words = t.toLowerCase().match(/\b[\w']+\b/g) || [];
  if (words.length >= 30) {
    const uniqueRatio = new Set(words).size / words.length;
    if (uniqueRatio < 0.18) return true;
  }
  const m = t.match(/(.{20,}?)\1{3,}/s);
  return Boolean(m);
}

async function _callModel(cfg, system, prompt, opts, model) {
  const r = await llm.chat(
    [{ role: 'system', content: system }, { role: 'user', content: prompt }],
    { provider: cfg.provider, model, maxTokens: opts.maxTokens || 1200, temperature: opts.temperature ?? 0.6 }
  );
  if (r && r.error) throw new Error(`${cfg.name} (${cfg.provider}/${model}): ${r.error}`);
  const raw = (r && r.content ? String(r.content) : '').trim();
  return (raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim() || raw);
}

const FALLBACK_PROVIDER = process.env.CREW_FALLBACK_PROVIDER || 'minimax';
const FALLBACK_MODEL = process.env.CREW_FALLBACK_MODEL || 'MiniMax-M2.7';

async function runRole(role, prompt, opts = {}) {
  const cfg = CREW[role] || CREW.orchestrator;
  if (!llm) throw new Error('llm-provider unavailable');
  const system = cfg.system + teamBrief(role);
  let out = null, firstErr = null;
  try { out = await _callModel(cfg, system, prompt, opts, cfg.model); }
  catch (e) { firstErr = e; }
  if ((firstErr || isDegenerate(out)) && cfg.provider !== FALLBACK_PROVIDER) {
    const fbCfg = { ...cfg, provider: FALLBACK_PROVIDER };
    out = await _callModel(fbCfg, system, prompt, opts, FALLBACK_MODEL);
  } else if (firstErr) {
    throw firstErr;
  }
  return out;
}

function compact(text, n = 1200) {
  const t = String(text || '').trim();
  return t.length > n ? t.slice(0, n) + '\n…[full artifact on disk]' : t;
}

async function runContentPipeline(topic, { onStage } = {}) {
  const job = registry && registry.start({ pipeline: 'content-pipeline', project: 'PURPCLAW', lane: 'Orchestrator', trigger: 'pipeline', risk: 'low', inputs: { topic } });
  const jid = job && job.job_id;
  const dir = path.join(PIPE_ROOT, jid || `pipe-${String(topic).replace(/\W+/g, '-').slice(0, 30)}`);
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  const out = { topic, dir, stages: {}, artifacts: {} };

  const stage = async (n, role, label, prompt, opts) => {
    if (jid) registry.step(jid, `${CREW[role].name}: ${label}`);
    const text = await runRole(role, prompt, { trigger: 'pipeline', ...opts });
    if (!text || !text.trim()) throw Object.assign(new Error(`output_blackhole: ${role} stage "${label}" returned 0 chars`), { blackhole: true, role });
    const file = path.join(dir, `stage-${n}-${role}.md`);
    try { fs.writeFileSync(file, `# ${CREW[role].name} — ${label}\n\nTopic: ${topic}\n\n${text}\n`, 'utf8'); } catch (_) {}
    out.stages[role] = text; out.artifacts[role] = file;
    if (jid) registry.output(jid, file, { kind: role });
    if (onStage) onStage(label, role, text);
    return text;
  };

  try {
    const research = await stage(1, 'analyst', 'research', `Research this topic for a content piece. Give key findings, angles, and sources:\n${topic}`);
    const content = await stage(2, 'writer', 'draft', `Write a tight, structured blog post.\nTopic: ${topic}\n\nResearch findings:\n${compact(research, 2000)}`, { maxTokens: 1800 });
    const brief = `Topic: ${topic}\n\nContent excerpt (full draft at ${out.artifacts.writer}):\n${compact(content, 1200)}`;
    const social = await stage(3, 'marketer', 'social', `From this content brief, write 5 social posts (mix platforms):\n\n${brief}`);
    const strategy = await stage(4, 'marketer', 'strategy', `From this content brief, build a concrete promotion + monetization plan (channels, sequence):\n\n${brief}`).catch(e => { if (e.blackhole) return ''; throw e; });
    out.stages.strategy = strategy;
    const report = { topic, dir, stages: Object.keys(out.artifacts), artifacts: out.artifacts, ok: true, at: new Date().toISOString() };
    try { fs.writeFileSync(path.join(dir, 'pipeline-report.json'), JSON.stringify(report, null, 2), 'utf8'); } catch (_) {}
    if (jid) registry.finish(jid, { status: 'complete', claim: `content pipeline for "${String(topic).slice(0, 60)}"`, proof: { result: 'pass', detail: `${Object.keys(out.artifacts).length} artifacts → ${dir}` } });
    out.ok = true; return out;
  } catch (e) {
    try { fs.writeFileSync(path.join(dir, 'pipeline-report.json'), JSON.stringify({ topic, dir, ok: false, error: e.message, blackhole: !!e.blackhole, artifacts: out.artifacts, at: new Date().toISOString() }, null, 2), 'utf8'); } catch (_) {}
    if (jid) registry.finish(jid, { status: 'failed', claim: e.message, proof: { result: 'fail', detail: e.blackhole ? 'output_blackhole' : 'error' } });
    out.ok = false; out.error = e.message; out.blackhole = !!e.blackhole; return out;
  }
}

function listCrew() { return ROLES.map(r => ({ role: r, ...CREW[r], system: undefined })); }

module.exports = { CREW, ROLES, ROUTING, SLASH, route, runRole, runContentPipeline, teamBrief, listCrew };

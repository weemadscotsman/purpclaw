/**
 * Counterfactual layer writer — derives "what worked instead" records from
 * Déjà Vu execution traces. Contract law: counterfactual entries may ONLY
 * come from a real fail→replace→success chain observed in traces. No
 * speculation, no synthetic chains.
 *
 * Chain detection: dejavu-index.jsonl fingerprints group attempts of the
 * same intent. A fingerprint whose earlier attempts failed (outcome !==
 * 'success') and a later attempt succeeded is a real counterfactual: the
 * delta between the failed sequence and the successful sequence IS the
 * lesson ("route X fails, route Y works").
 */
'use strict';

const fs = require('fs');
const path = require('path');

const DEJAVU_INDEX = path.join(process.cwd(), '.purpclaw', 'memory', 'dejavu-index.jsonl');

function readTraces(file = DEJAVU_INDEX) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split('\n').filter(Boolean)
    .map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
}

function failed(r) {
  return r.outcome !== 'success' || (r.errorClass && r.errorClass !== 'none');
}

/**
 * Find real fail→replace→success chains. Grouping key is NORMALIZED INTENT,
 * not fingerprint: dejavu fingerprints embed the outcome, so a failed attempt
 * and its successful retry never share an fp by construction. The lesson
 * lives at the first success that follows at least one failed attempt of the
 * same intent — later successes add nothing new.
 */
function detectChains(traces) {
  const byIntent = new Map();
  for (const t of traces) {
    const k = String(t.intent || '').toLowerCase().trim().slice(0, 60);
    if (!k) continue;
    if (!byIntent.has(k)) byIntent.set(k, []);
    byIntent.get(k).push(t);
  }
  const chains = [];
  for (const [, attempts] of byIntent) {
    const sorted = attempts.slice().sort((a, b) => String(a.at).localeCompare(String(b.at)));
    const firstWinIdx = sorted.findIndex(r => r.outcome === 'success');
    if (firstWinIdx <= 0) continue; // no success, or first-try success → no counterfactual
    const win = sorted[firstWinIdx];
    const fails = sorted.slice(0, firstWinIdx).filter(failed);
    if (!fails.length) continue;
    const seqOf = r => Array.isArray(r.sequence)
      ? r.sequence.map(s => s && s.tool).filter(Boolean).join('>')
      : String(r.sequence || 'unknown');
    chains.push({
      fingerprint: win.fp,
      intent: sorted[0].intent || '',
      failures: fails.map(f => ({
        route: seqOf(f),
        outcome: f.outcome,
        errorClass: f.errorClass || 'unknown',
        at: f.at,
      })),
      success: {
        route: seqOf(win),
        outcome: 'success',
        at: win.at,
      },
      attempts: sorted.length,
    });
  }
  return chains.sort((a, b) => String(b.success.at).localeCompare(String(a.success.at)));
}

/**
 * Materialize detected chains as durable counterfactual records.
 * Idempotent per fingerprint+success-at: re-running does not duplicate.
 * Returns { recorded, skipped, examples }.
 */
async function harvest({ gateway } = {}) {
  const gw = gateway || require('./memory-gateway');
  const chains = detectChains(readTraces());
  let recorded = 0;
  const examples = [];
  for (const c of chains) {
    const failedRoutes = [...new Set(c.failures.map(f => f.route))];
    const okRoute = c.success.route;
    const dedupeTag = 'cf:' + c.intent.slice(0, 40) + ':' + c.success.at;
    const text = [
      `Counterfactual (${dedupeTag}):`,
      `intent: ${c.intent}`,
      `FAILED routes: ${failedRoutes.join('; ') || '(unrecorded)'}`,
      `WORKING route: ${okRoute}`,
      `evidence: ${c.failures.length} failed attempt(s) of same intent, then success at ${c.success.at} (${c.attempts} attempts total)`,
    ].join('\n');
    // gateway.recall is ASYNC (returns a Promise). Awaiting it is mandatory:
    // unawaited, existing.items is always undefined and dedupe never fires.
    const existing = await gw.recall({ query: dedupeTag, layers: ['counterfactual'], limit: 1 });
    if (existing && Array.isArray(existing.items) && existing.items.some(i => (i.text || '').includes(dedupeTag))) {
      continue; // already harvested
    }
    const w = await gw.record({
      layer: 'counterfactual',
      kind: 'lesson',
      source: 'dejavu',
      content: { text },
      scope: {
        fingerprint: c.fingerprint,
        dedupeTag,
        failedRoutes,
        workingRoute: okRoute,
        attempts: c.attempts,
        errorClasses: [...new Set(c.failures.map(f => f.errorClass))],
      },
      importance: 0.8,
    });
    if (w.ok !== false) {
      recorded++;
      if (examples.length < 3) examples.push({ intent: c.intent, workingRoute: okRoute });
    }
  }
  return { chainsDetected: chains.length, recorded, examples };
}

module.exports = { readTraces, failed, detectChains, harvest };

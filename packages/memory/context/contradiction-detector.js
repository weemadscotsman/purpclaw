'use strict';
/**
 * version : 1.0.0  created : 2026-08-04T16:00:00Z  session : memory-lifecycle-v1
 * purpose : Detects and flags contradictions between memory items. Never resolves silently.
 */

/**
 * packages/memory/context/contradiction-detector.js
 * ================================================
 * Detects and flags contradictions between incoming memory items
 * and existing items in the same layer.
 *
 * Contradiction is NOT auto-resolution — it is represented, not flattened.
 * The context assembler shows both facts + the conflict relationship.
 *
 * Contradiction signals:
 *   - Same entity, opposing predicates (e.g. "API is at services/api" vs "API is at lib/api")
 *   - Same project, same kind, conflicting state/status
 *   - Superseded fact still returned as current
 *   - Verified fact conflicts with unverified but recent claim
 *
 * Status lifecycle:
 *   asserted → contradicted (when verified counter-evidence appears)
 *   verified → superseded (when a newer verified fact replaces it)
 */

const MAX_CONTRADICTION_AGE_DAYS = 30;

/**
 * Normalise a summary for comparison — lowercase, strip extra whitespace.
 */
function _norm(s) {
  return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 200);
}

/**
 * Extract potential entity mentions from a summary.
 * Looks for camelCase, PascalCase, slash-paths, and dot-paths.
 */
function _extractEntities(summary) {
  if (!summary) return [];
  const matches = summary.match(/[A-Z][a-z]+(?:[A-Z][a-z]+)+|[a-zA-Z0-9_/.-]+/g) || [];
  return [...new Set(matches)];
}

/**
 * Determine if two memory items contradict each other.
 *
 * @param {Object} incoming - New item being considered
 * @param {Object} existing  - Existing item in storage
 * @returns {Object|null}    - Contradiction record or null
 */
function detectPair(incoming, existing) {
  if (!incoming || !existing) return null;
  if (incoming.memoryId === existing.memoryId) return null;
  if (incoming.layer !== existing.layer) return null;

  const incNorm = _norm(incoming.content?.summary);
  const existNorm = _norm(existing.content?.summary);

  // No meaningful text to compare
  if (!incNorm || !existNorm) return null;
  if (incNorm === existNorm) return null;

  // ── Exact string negation detection ──────────────────────────────────────
  const negations = [
    'not', "n't", 'never', 'no longer', 'instead',
    'was moved to', 'moved from', 'replaced by', 'superseded by',
    'is at', "isn't at", "is not at",
    'is a', "isn't a", "is not a",
    'can', "can't", 'cannot',
    'will', "won't", 'will not',
  ];

  const incNeg = negations.some(n => incNorm.includes(n));
  const existNeg = negations.some(n => existNorm.includes(n));

  // Both mention negation — possible contradiction
  if (incNeg && existNeg) {
    // Check if one is the negation of the other
    const incPositive = incNeg ? negations.find(n => incNorm.includes(n)) : null;
    const existPositive = existNeg ? negations.find(n => existNorm.includes(n)) : null;
    // If one says "is" and other says "isn't" — contradiction
    if (incPositive !== existPositive) {
      // Same subject?
      const incSubj = incNorm.replace(/not|n't|never|no longer|instead/g, '').trim().slice(0, 80);
      const existSubj = existNorm.replace(/not|n't|never|no longer|instead/g, '').trim().slice(0, 80);
      if (incSubj === existSubj) {
        return {
          type: 'negation',
          incomingId: incoming.memoryId,
          existingId: existing.memoryId,
          layer: incoming.layer,
          incoming: { summary: incoming.content?.summary, status: incoming.truth?.status },
          existing: { summary: existing.content?.summary, status: existing.truth?.status },
          severity: _severity(incoming, existing),
          resolution: 'unresolved',
        };
      }
    }
  }

  // ── Path/entity contradiction ─────────────────────────────────────────────
  // Different locations for the same entity
  const incEnts = _extractEntities(incoming.content?.summary);
  const existEnts = _extractEntities(existing.content?.summary);
  if (incEnts.length > 0 && existEnts.length > 0) {
    const shared = incEnts.filter(e => existEnts.includes(e));
    if (shared.length > 0) {
      // Both talk about the same entity — check for location/definition conflicts
      const incLoc = _extractLocation(incNorm);
      const existLoc = _extractLocation(existNorm);
      if (incLoc && existLoc && incLoc !== existLoc) {
        return {
          type: 'location',
          entity: shared[0],
          incomingId: incoming.memoryId,
          existingId: existing.memoryId,
          layer: incoming.layer,
          incoming: { summary: incoming.content?.summary, location: incLoc },
          existing: { summary: existing.content?.summary, location: existLoc },
          severity: _severity(incoming, existing),
          resolution: 'unresolved',
        };
      }
    }
  }

  // ── Temporal ordering conflict ──────────────────────────────────────────
  // If incoming is verified and existing is verified but newer → check ordering
  if (incoming.truth?.status === 'verified' && existing.truth?.status === 'verified') {
    const incTime = incoming.time?.createdAt ? new Date(incoming.time.createdAt).getTime() : 0;
    const existTime = existing.time?.createdAt ? new Date(existing.time.createdAt).getTime() : 0;
    const ageDays = (Date.now() - existTime) / 86_400_000;
    if (ageDays < MAX_CONTRADICTION_AGE_DAYS && Math.abs(incTime - existTime) > 86_400_000) {
      // Same entity but significantly different timestamps — check for state transition
      if (_sameTopic(incNorm, existNorm)) {
        return {
          type: 'state_change',
          incomingId: incoming.memoryId,
          existingId: existing.memoryId,
          layer: incoming.layer,
          incoming: { summary: incoming.content?.summary, createdAt: incoming.time?.createdAt },
          existing: { summary: existing.content?.summary, createdAt: existing.time?.createdAt },
          severity: 0.3,
          resolution: 'may_be_state_transition',
        };
      }
    }
  }

  return null;
}

function _extractLocation(text) {
  // Look for paths: services/foo, lib/bar, packages/baz
  const m = text.match(/(?:services|lib|packages|apps|src|scripts|docs)\/[a-zA-Z0-9_/-]+/);
  return m ? m[0] : null;
}

function _sameTopic(a, b) {
  // Rough topic match: first 60 chars after removing common verbs/prepositions
  const strip = s => s.replace(/\b(is|at|was|has|is a|the|an|in|on|to|and|or)\b/g, '').replace(/\s+/g, ' ').trim();
  const sa = strip(a).slice(0, 60);
  const sb = strip(b).slice(0, 60);
  return sa === sb;
}

function _severity(incoming, existing) {
  // Verified vs unverified = high severity
  if (incoming.truth?.status === 'verified' && existing.truth?.status !== 'verified') return 0.9;
  if (existing.truth?.status === 'verified' && incoming.truth?.status !== 'verified') return 0.9;
  // Both verified = medium
  if (incoming.truth?.status === 'verified' && existing.truth?.status === 'verified') return 0.5;
  // Both asserted = low
  return 0.3;
}

/**
 * Check an incoming item against a list of existing items.
 * Returns all detected contradictions.
 *
 * @param {Object} incoming      - New item to check
 * @param {Object[]} existing     - Items already in storage/layer
 * @returns {Object[]}            - List of contradiction records
 */
function detect(incoming, existing = []) {
  if (!incoming || !Array.isArray(existing)) return [];
  const contradictions = [];
  for (const ex of existing) {
    const c = detectPair(incoming, ex);
    if (c) contradictions.push(c);
  }
  return contradictions;
}

/**
 * Format a contradiction for human-readable context injection.
 * Used by the context assembler to surface conflicts.
 */
function format(contradiction) {
  const { type, incoming, existing, severity, resolution, entity } = contradiction;
  if (type === 'location' && entity) {
    return `⚠️  Conflict: "${entity}" — incoming says "${incoming.summary?.slice(0, 80)}" but existing memory says "${existing.summary?.slice(0, 80)}". [${resolution}]`;
  }
  if (type === 'negation') {
    return `⚠️  Contradiction: "${incoming.summary?.slice(0, 80)}" contradicts "${existing.summary?.slice(0, 80)}". [${resolution}]`;
  }
  if (type === 'state_change') {
    return `ℹ️  Possible state transition: newer fact supersedes older: "${existing.summary?.slice(0, 80)}" → "${incoming.summary?.slice(0, 80)}". [${resolution}]`;
  }
  return `⚠️  Conflict detected between "${incoming.summary?.slice(0, 60)}" and "${existing.summary?.slice(0, 60)}"`;
}

module.exports = { detect, detectPair, format };

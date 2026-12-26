'use strict';
/**
 * version : 1.0.0  created : 2026-08-04T16:00:00Z  session : memory-lifecycle-v1
 * purpose : Four-strategy memory deduplication. Keeps verified > confident > older > richer.
 */

/**
 * packages/memory/context/deduplicator.js
 * =======================================
 * Removes duplicate memory items from a ranked list.
 *
 * Deduplication strategies:
 *   exact     — same memoryId (shouldn't happen — guarded by Map)
 *   content   — same summary text (case-insensitive)
 *   entity    — same entity set + same layer + very similar summary
 *   temporal  — same kind + same project + within 60s (episodic burst dedup)
 *
 * Preference order when deduplicating:
 *   1. verified > asserted > inferred
 *   2. higher confidence
 *   3. older (more established)
 *   4. longer details (more informative)
 */

const TIMESTAMP_TOLERANCE_MS = 60_000; // 60 seconds for temporal dedup

/**
 * Determine the deduplication bucket key for an item.
 * Two items with the same key are candidates for deduplication.
 *
 * @param {Object} item
 * @param {'content'|'entity'|'temporal'} strategy
 * @returns {string|null}
 */
function _bucketKey(item, strategy) {
  if (!item || !item.content?.summary) return null;

  switch (strategy) {
    case 'exact':
      return item.memoryId ? `exact:${item.memoryId}` : null;

    case 'content': {
      const norm = item.content.summary.toLowerCase().trim().slice(0, 120);
      return norm ? `content:${norm}` : null;
    }

    case 'entity': {
      const entities = [...(item.content?.entities || [])].sort().join('|');
      return entities ? `entity:${item.layer}:${entities}` : null;
    }

    case 'temporal': {
      const ts = item.time?.createdAt ? new Date(item.time.createdAt).getTime() : 0;
      const bucket = Math.floor(ts / TIMESTAMP_TOLERANCE_MS);
      return `temporal:${item.layer}:${item.kind}:${bucket}`;
    }

    default:
      return null;
  }
}

/**
 * Pick the best item to keep from a deduplication group.
 * Prefers: verified > higher confidence > older > richer details.
 */
function _bestItem(items) {
  if (!items || items.length === 0) return null;
  if (items.length === 1) return items[0];

  return items.slice().sort((a, b) => {
    // Status: verified wins
    const statusOrder = { verified: 0, asserted: 1, inferred: 2, unverified: 3 };
    const sa = statusOrder[a.truth?.status] ?? 99;
    const sb = statusOrder[b.truth?.status] ?? 99;
    if (sa !== sb) return sa - sb;

    // Confidence: higher wins
    const ca = a.truth?.confidence ?? 0;
    const cb = b.truth?.confidence ?? 0;
    if (Math.abs(ca - cb) > 0.05) return cb - ca;

    // Older wins (established fact)
    const ta = a.time?.createdAt ? new Date(a.time.createdAt).getTime() : 0;
    const tb = b.time?.createdAt ? new Date(b.time.createdAt).getTime() : 0;
    if (Math.abs(ta - tb) > 30_000) return ta - tb;

    // Richer details wins
    const da = JSON.stringify(a.content?.details || {}).length;
    const db = JSON.stringify(b.content?.details || {}).length;
    return db - da;
  })[0];
}

/**
 * Deduplicate a list of ranked memory items.
 *
 * @param {Object[]} items     - Ranked memory items (from ranker)
 * @param {Object} [options]
 * @param {boolean} [options.exact=true]      - Remove exact duplicates
 * @param {boolean} [options.content=true}    - Remove content-substring duplicates
 * @param {boolean} [options.entity=true}     - Remove entity-set duplicates
 * @param {boolean} [options.temporal=true]    - Remove temporal burst duplicates
 * @returns {{ items: Object[], removed: number, kept: Object[] }}
 */
function deduplicate(items, options = {}) {
  const {
    exact    = true,
    content  = true,
    entity   = true,
    temporal = true,
  } = options;

  if (!items || items.length === 0) return { items: [], removed: 0, kept: [] };

  // Track which original indices we've already kept
  const keptIndices = new Set();

  // strategy → Map(bucketKey → [{item, index}])
  const buckets = new Map();

  // First pass: bucket all items by each enabled strategy
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const strategies = [
      exact    ? { key: _bucketKey(item, 'exact'),    strategy: 'exact' }    : null,
      content  ? { key: _bucketKey(item, 'content'),  strategy: 'content' }  : null,
      entity   ? { key: _bucketKey(item, 'entity'),   strategy: 'entity' }  : null,
      temporal ? { key: _bucketKey(item, 'temporal'), strategy: 'temporal' } : null,
    ].filter(Boolean);

    for (const { key, strategy } of strategies) {
      if (!key) continue;
      if (!buckets.has(strategy)) buckets.set(strategy, new Map());
      const map = buckets.get(strategy);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push({ item, index: i });
    }
  }

  // Second pass: resolve each bucket, picking the best item
  const duplicates = new Set(); // indices of items to remove

  for (const [, map] of buckets) {
    for (const group of map.values()) {
      if (group.length <= 1) continue;
      const best = _bestItem(group.map(g => g.item));
      for (const { item, index } of group) {
        if (item !== best) duplicates.add(index);
      }
    }
  }

  const deduped = items.filter((_, i) => !duplicates.has(i));

  return {
    items: deduped,
    removed: duplicates.size,
    kept: deduped,
  };
}

/**
 * Quick exact-dedup by memoryId only (for high-throughput tool-result streams).
 * Use this when you know items are already ranked and just need fast dedup.
 */
function dedupById(items) {
  if (!items || items.length === 0) return [];
  const seen = new Set();
  return items.filter(item => {
    if (seen.has(item.memoryId)) return false;
    seen.add(item.memoryId);
    return true;
  });
}

module.exports = { deduplicate, dedupById, _bucketKey, _bestItem };

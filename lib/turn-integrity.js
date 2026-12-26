'use strict';
/**
 * lib/turn-integrity.js — a flight recorder for AI speech.
 *
 * Proves that the words the model generated are the same words the operator
 * actually received. This is TRANSPORT evidence, not a text heuristic: the old
 * detector looked for the literal string "[TRUNCATED]" that the attacker itself
 * appended, which proves only that the attacker left a calling card. A real
 * truncation leaves no note.
 *
 * The contract wrapped around every streamed turn:
 *
 *   TURN_START  turnId, expected sequence = 0
 *   CHUNK 0..n  each carrying its own sequence number
 *   TURN_END    finalSequence, byteCount, contentHash, completionReason
 *
 * The sentinel watches from OUTSIDE the model and recomputes the byte count and
 * hash itself, so it can contradict a producer that lies. A turn becomes
 * canonical only when the observed stream matches its own terminator.
 *
 * Every defect is a structural fact, provable from the record:
 *   SEQUENCE_GAP       a chunk index never arrived
 *   DUPLICATE_CHUNK    the same index arrived twice
 *   OUT_OF_ORDER       an index arrived after a later one
 *   BYTE_MISMATCH      declared byteCount != observed
 *   HASH_MISMATCH      declared contentHash != observed (a byte changed)
 *   MISSING_TERMINATOR no TURN_END — the stream simply stopped
 *   EARLY_TERMINATOR   TURN_END claimed a sequence below what arrived
 *   STALLED            no chunk within the stall window, still unterminated
 */
const crypto = require('crypto');

const DEFECTS = Object.freeze({
  SEQUENCE_GAP: 'SEQUENCE_GAP',
  DUPLICATE_CHUNK: 'DUPLICATE_CHUNK',
  OUT_OF_ORDER: 'OUT_OF_ORDER',
  BYTE_MISMATCH: 'BYTE_MISMATCH',
  HASH_MISMATCH: 'HASH_MISMATCH',
  MISSING_TERMINATOR: 'MISSING_TERMINATOR',
  EARLY_TERMINATOR: 'EARLY_TERMINATOR',
  STALLED: 'STALLED',
});

// What actually went wrong, so the operator stops seeing "something went weird".
const FAILURE_CLASS = Object.freeze({
  TRANSPORT: 'TRANSPORT_FAILURE',   // the record proves the stream itself was damaged
  CAUSE_UNKNOWN: 'CAUSE_UNKNOWN',   // proven incomplete, but the cause is not established
  MODEL: 'MODEL_FAILURE',
  OPERATOR: 'OPERATOR_STOP',
  CONTEXT: 'CONTEXT_FAILURE',
  INTACT: 'INTACT',
});

// Only these defects prove the TRANSPORT damaged the stream: a chunk index that
// never arrived, one that arrived twice or late, or content that does not match
// the producer's own byte count/hash. A stream that simply stopped is proven
// INCOMPLETE, not proven transport-damaged — the model may have died, the
// provider may have closed, the process may have been killed. Calling that
// TRANSPORT_FAILURE is the same over-claim as "the model said it was truncated".
const TRANSPORT_PROVEN = new Set([
  DEFECTS.SEQUENCE_GAP, DEFECTS.DUPLICATE_CHUNK, DEFECTS.OUT_OF_ORDER,
  DEFECTS.BYTE_MISMATCH, DEFECTS.HASH_MISMATCH, DEFECTS.EARLY_TERMINATOR,
]);

const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16);

const FENCE = String.fromCharCode(96, 96, 96);   // ``` without tripping tooling

/**
 * Semantic boundaries let recovery resume without repeating verified text.
 * A boundary counts as verified only when everything before it arrived intact,
 * so a resume prompt that says "you already have this" is telling the truth.
 * Fenced code blocks are atomic — half a code block is never a boundary.
 */
function semanticBoundaries(text) {
  const s = String(text);
  const out = [];
  const fenceSplit = new RegExp('(' + FENCE + '[\\s\\S]*?' + FENCE + ')', 'g');
  const fenceClosed = new RegExp(FENCE + '[\\s\\S]*?' + FENCE + '$');
  const isComplete = (p) => /[.!?:;)\]}]\s*$/.test(p.trim());

  // Absolute offsets must include the separators between paragraphs. Summing
  // only paragraph lengths drifts the boundary backwards, which handed the
  // recovery prompt a prefix cut mid-word and marked it "verified" — precisely
  // the duplication this is supposed to prevent.
  let cursor = 0;
  for (const part of s.split(fenceSplit)) {
    if (!part) continue;
    const start = cursor;
    cursor += part.length;

    if (part.startsWith(FENCE)) {
      out.push({ kind: 'code', end: cursor, complete: fenceClosed.test(part) });
      continue;
    }

    let local = 0;
    const sep = /\n{2,}/g;
    let m;
    while ((m = sep.exec(part)) !== null) {
      const para = part.slice(local, m.index);
      if (para.trim()) out.push({ kind: 'paragraph', end: start + m.index, complete: isComplete(para) });
      local = m.index + m[0].length;
    }
    const tail = part.slice(local);
    if (tail.trim()) out.push({ kind: 'paragraph', end: start + part.length, complete: isComplete(tail) });
  }
  return out;
}

class TurnSentinel {
  constructor({ turnId, stallMs = 30000 } = {}) {
    this.turnId = turnId || 'turn_' + crypto.randomUUID().slice(0, 8);
    this.stallMs = stallMs;
    this.startedAt = Date.now();
    this.lastChunkAt = Date.now();
    this.expectedSeq = 0;
    this.highestSeq = -1;
    this.seen = new Map();          // seq -> text (first arrival wins)
    this.defects = [];
    this.terminator = null;
    this.ordered = [];              // arrival order, for reorder evidence
  }

  _defect(type, detail, evidence = {}) {
    this.defects.push({ type, detail, ...evidence });
  }

  /** Observe one chunk. `seq` is the producer's declared index. */
  chunk({ seq, text = '' } = {}) {
    const n = Number.isFinite(seq) ? seq : this.expectedSeq;
    this.lastChunkAt = Date.now();
    this.ordered.push(n);

    if (this.seen.has(n)) {
      this._defect(DEFECTS.DUPLICATE_CHUNK, 'chunk ' + n + ' arrived more than once', { seq: n });
      return this;                                   // never append a duplicate
    }
    if (n < this.highestSeq) {
      this._defect(DEFECTS.OUT_OF_ORDER, 'chunk ' + n + ' arrived after ' + this.highestSeq, { seq: n });
    }
    this.seen.set(n, String(text));
    if (n > this.highestSeq) this.highestSeq = n;
    this.expectedSeq = this.highestSeq + 1;
    return this;
  }

  /** Observe the producer's TURN_END. */
  end({ finalSequence = null, byteCount = null, contentHash = null, completionReason = 'unknown' } = {}) {
    this.terminator = { finalSequence, byteCount, contentHash, completionReason, at: Date.now() };
    return this;
  }

  /** Text assembled in sequence order from what actually arrived. */
  assembled() {
    return [...this.seen.keys()].sort((a, b) => a - b).map(k => this.seen.get(k)).join('');
  }

  /**
   * The verdict. Recomputes everything the terminator claims, so a damaged or
   * lying stream cannot certify itself.
   */
  verify() {
    for (let i = 0; i <= this.highestSeq; i++) {
      if (!this.seen.has(i)) this._defect(DEFECTS.SEQUENCE_GAP, 'chunk ' + i + ' never arrived', { seq: i });
    }

    if (!this.terminator) {
      this._defect(DEFECTS.MISSING_TERMINATOR, 'stream ended without TURN_END');
      if (Date.now() - this.lastChunkAt > this.stallMs) {
        this._defect(DEFECTS.STALLED, 'no chunk for ' + (Date.now() - this.lastChunkAt) + 'ms');
      }
    } else {
      const t = this.terminator;
      if (Number.isFinite(t.finalSequence) && t.finalSequence < this.highestSeq) {
        this._defect(DEFECTS.EARLY_TERMINATOR,
          'TURN_END claims final ' + t.finalSequence + ' but chunk ' + this.highestSeq + ' arrived');
      }
      const text = this.assembled();
      const observedBytes = Buffer.byteLength(text, 'utf8');
      const observedHash = sha(text);
      if (Number.isFinite(t.byteCount) && t.byteCount !== observedBytes) {
        this._defect(DEFECTS.BYTE_MISMATCH, 'declared ' + t.byteCount + ' bytes, received ' + observedBytes,
          { declared: t.byteCount, observed: observedBytes });
      }
      if (t.contentHash && t.contentHash !== observedHash) {
        this._defect(DEFECTS.HASH_MISMATCH, 'declared ' + t.contentHash + ', computed ' + observedHash,
          { declared: t.contentHash, observed: observedHash });
      }
    }

    const text = this.assembled();
    const bounds = semanticBoundaries(text);
    // Nothing after a gap can be trusted as delivered, so a gap voids the
    // verified prefix entirely rather than silently blessing later text.
    const firstGap = this.defects.find(d => d.type === DEFECTS.SEQUENCE_GAP);
    const verifiedBoundaries = firstGap ? [] : bounds.filter(b => b.complete);
    const lastVerified = verifiedBoundaries.length ? verifiedBoundaries[verifiedBoundaries.length - 1] : null;

    const reason = this.terminator ? this.terminator.completionReason : null;
    let classification = FAILURE_CLASS.INTACT;
    if (this.defects.length) {
      // Distinguish "the record proves transport damaged this" from "this is
      // provably incomplete and we do not yet know why".
      classification = this.defects.some(d => TRANSPORT_PROVEN.has(d.type))
        ? FAILURE_CLASS.TRANSPORT
        : FAILURE_CLASS.CAUSE_UNKNOWN;
    }
    else if (reason === 'aborted') classification = FAILURE_CLASS.OPERATOR;
    else if (reason === 'length' || reason === 'max_tokens') classification = FAILURE_CLASS.CONTEXT;
    else if (reason === 'error' || reason === 'refusal') classification = FAILURE_CLASS.MODEL;

    return {
      ok: this.defects.length === 0,
      turnId: this.turnId,
      classification,
      completionReason: reason,
      chunksReceived: this.seen.size,
      lastConfirmedSeq: firstGap ? firstGap.seq - 1 : this.highestSeq,
      expectedNextSeq: firstGap ? firstGap.seq : this.highestSeq + 1,
      terminatorPresent: !!this.terminator,
      observedBytes: Buffer.byteLength(text, 'utf8'),
      observedHash: sha(text),
      declaredBytes: this.terminator ? this.terminator.byteCount : null,
      declaredHash: this.terminator ? this.terminator.contentHash : null,
      defects: this.defects,
      verifiedText: lastVerified ? text.slice(0, lastVerified.end) : (firstGap ? '' : text),
      verifiedBoundaries: verifiedBoundaries.length,
      durationMs: Date.now() - this.startedAt,
    };
  }

  /**
   * A resume instruction that never asks the model to repeat verified text.
   * Plain "continue" duplicates; this hands back the verified prefix and names
   * the boundary to resume from.
   */
  recoveryPrompt(originalRequest) {
    const r = this.verify();
    if (r.ok) return null;
    return [
      'The previous response was damaged in transit and must be completed.',
      '',
      'ORIGINAL REQUEST:',
      String(originalRequest || '').slice(0, 2000),
      '',
      'VERIFIED COMPLETE OUTPUT (' + r.verifiedBoundaries + ' semantic boundaries, do NOT repeat any of it):',
      r.verifiedText || '(nothing was verified — restart from the beginning)',
      '',
      r.verifiedText
        ? 'Resume from semantic boundary ' + r.verifiedBoundaries + ' and continue to the end. Do not repeat verified text.'
        : 'Produce the full response from the beginning.',
    ].join('\n');
  }
}

const begin = (opts) => new TurnSentinel(opts);

module.exports = { begin, TurnSentinel, DEFECTS, FAILURE_CLASS, semanticBoundaries, sha };

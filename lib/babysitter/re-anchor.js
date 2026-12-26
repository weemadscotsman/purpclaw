'use strict';
// Babysitter — re-anchor gate.
// End-of-run comparison: did the final output + touched files actually
// address the immutable ROOT_REQUEST? Deterministic; never calls an LLM.
// Returns a verdict the loop may treat as blocking or advisory.

const DRIFT = (() => { try { return require('./drift-detector'); } catch { return null; } })();

/**
 * @param {{text:string, intentClass:string}} rootRequest
 * @param {string} finalContent - total reply text for the run
 * @param {string[]} filesTouched - file paths seen in tool args this run
 * @returns {{ok:boolean, reason:string|null, score:number}}
 */
function reAnchor({ rootRequest, finalContent, filesTouched = [] }) {
  if (!rootRequest || !rootRequest.text) return { ok: true, reason: null, score: 0 };

  const text = String(finalContent || '');
  if (!text.trim()) {
    return { ok: false, reason: 'empty_reply', score: 100 };
  }

  // Cheap relevance: does the reply mention any meaningful token of the ask?
  // Drift-detector's evaluate() scores tool/file drift; here we additionally
  // require reply-text relevance to the root request tokens.
  let d = { score: 0, reasons: [] };
  if (DRIFT && typeof DRIFT.evaluate === 'function') {
    d = DRIFT.evaluate({
      rootRequest,
      recentTools: ['reply'],
      mutationTool: false,
      filesTouched,
      nextActions: ['done'],
    });
  }
  if (text.trim().length >= 20 && !mentionsAnyToken(text, rootRequest.text)) {
    d.score = Math.max(d.score, 65);
    d.reasons.push('reply-ignores-root-request-tokens');
  }

  // Reply-length sanity: a one-word answer to a long execution request is
  // suspect unless the request was tiny itself.
  if (rootRequest.text.length > 120 && text.length < 40) {
    return { ok: false, reason: 'reply_far_shorter_than_ask', score: 70 };
  }

  if (d.score >= 60) {
    return { ok: false, reason: `drift:${d.reasons.join(';')}`, score: d.score };
  }

  return { ok: true, reason: null, score: d.score };
}

// True when the reply text mentions at least one meaningful token of the ask.
function mentionsAnyToken(replyText, rootText) {
  const tokens = String(rootText || '').toLowerCase().split(/\s+/)
    .filter(w => w.length > 3);
  const reply = String(replyText || '').toLowerCase();
  return tokens.some(t => reply.includes(t));
}

module.exports = { reAnchor };

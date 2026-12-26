'use strict';
/**
 * lib/thinking-filter.js — STATEFUL reasoning/stream separator (Stream Law).
 *
 * Why stateful: chunks can split tags mid-way ("<thi" + "nk>"). Per-chunk
 * regex cannot see that. This filter carries partial-tag state across chunks.
 *
 * Laws implemented:
 *  - chunk.content is the ONLY source of visible output.
 *  - chunk.reasoning_content is counted, NEVER emitted.
 *  - </think> closes <think>; </thinking> closes <thinking>. No cross-tag.
 *  - Generic <...> tags are NOT stripped — legitimate markup survives.
 *
 * Usage:
 *   const f = createThinkingFilter();
 *   for (const chunk of stream) {
 *     const { visible } = f.push(chunk.content || '');
 *     if (visible) emit(visible);
 *     if (chunk.reasoning_content) f.countReasoning(chunk.reasoning_content.length);
 *   }
 */

const OPEN_TAGS = ['<think>', '<thinking>'];
const CLOSE_FOR = { '<think>': '</think>', '<thinking>': '</thinking>' };

function createThinkingFilter(onReasoningDelta) {
  let state = 'VISIBLE';        // VISIBLE | THINKING
  let closeTag = null;          // which close tag we're waiting for
  let carry = '';               // VISIBLE: partial open-tag fragment across chunks
  let thinkCarry = '';          // THINKING: tail that may complete the close tag
  let visibleContentLength = 0;
  let reasoningLength = 0;

  function countReasoning(n) { reasoningLength += n || 0; }

  /** Feed one chunk of provider `content`; returns { visible } to emit. */
  function push(chunk) {
    let data = carry + thinkCarry + String(chunk ?? '');
    carry = ''; thinkCarry = '';
    let visible = '';

    while (data.length) {
      if (state === 'VISIBLE') {
        // look for earliest open tag
        let idx = -1, tag = null;
        for (const t of OPEN_TAGS) {
          const i = data.indexOf(t);
          if (i !== -1 && (idx === -1 || i < idx)) { idx = i; tag = t; }
        }
        if (idx === -1) {
          // No full open tag. Hold back a tail that could be a partial tag.
          const maxTagLen = Math.max(...OPEN_TAGS.map(t => t.length));
          const hold = data.length > maxTagLen ? maxTagLen - 1 : data.length;
          const safeCut = data.length - hold;
          if (safeCut > 0) { visible += data.slice(0, safeCut); data = data.slice(safeCut); }
          carry += data; data = '';
        } else {
          if (idx > 0) visible += data.slice(0, idx);
          closeTag = CLOSE_FOR[tag];
          state = 'THINKING';
          data = data.slice(idx + tag.length);
        }
      } else {
        // THINKING — look for the matching close tag
        const search = thinkCarry + data;   // (thinkCarry already merged above)
        const i = search.indexOf(closeTag);
        if (i === -1) {
          // Hold back a tail that could be a partial close tag; the rest is reasoning.
          const hold = Math.min(search.length, closeTag.length - 1);
          const consumed = search.slice(0, search.length - hold);
          if (consumed && onReasoningDelta) onReasoningDelta(consumed.length);
          reasoningLength += 0;
          thinkCarry = search.slice(search.length - hold);
          data = '';
          break;
        } else {
          if (onReasoningDelta) onReasoningDelta(i);
          data = search.slice(i + closeTag.length); // discard through close tag
          state = 'VISIBLE';
          closeTag = null;
        }
      }
    }
    visibleContentLength += visible.length;
    return { visible };
  }

  /** Flush any carried partial that never completed (end of stream). */
  function flush() {
    let out = '';
    if (state === 'VISIBLE' && carry) { out = carry; carry = ''; }
    // THINKING at end: thinkCarry was never closed — it stays suppressed (law).
    thinkCarry = '';
    visibleContentLength += out.length;
    return out;
  }

  return {
    push,
    flush,
    countReasoning,
    get counts() { return { visibleContentLength, reasoningLength }; },
    get state() { return state; },
  };
}

module.exports = { createThinkingFilter };

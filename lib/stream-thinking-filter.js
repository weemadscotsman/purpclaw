'use strict';
/**
 * Stateful stream thinking filter — STREAM LAW enforcement.
 *
 * chunk.content is the ONLY source of visible output.
 * chunk.reasoning / reasoning_content is counted (reasoningLength) and NEVER emitted.
 *
 * <think>...</think> and <thinking>...</thinking> blocks inside visible content
 * are removed by a STATEFUL parser that buffers partial tag fragments across
 * chunks ("<thi" + "nk>"). Matching closes are exact: </think> ends <think>,
 * </thinking> ends <thinking>. No cross-tag matching, no generic tag stripping —
 * legitimate XML/HTML/code in assistant output survives untouched.
 */

const OPEN_TAGS = ['<think>', '<thinking>'];
const CLOSE_FOR = { '<think>': '</think>', '<thinking>': '</thinking>' };

class ThinkingFilter {
  constructor() {
    this.state = 'VISIBLE';       // VISIBLE | THINKING
    this.activeTag = null;        // '<think>' | '<thinking>' when THINKING
    this.buffer = '';             // partial-tag carry across chunks
    this.reasoningLength = 0;
    this.visibleContentLength = 0;
  }

  /** Feed one chunk's raw visible-channel text. Returns text safe to emit. */
  push(text) {
    if (!text) return '';
    this.buffer += text;
    let out = '';
    // Loop until the buffer can't be resolved further.
    for (;;) {
      if (this.state === 'VISIBLE') {
        const open = this._earliest(this.buffer, OPEN_TAGS);
        if (!open) {
          // No complete open tag. Hold back a tail that could be a tag prefix.
          const hold = this._prefixHold(this.buffer, OPEN_TAGS);
          out += this.buffer.slice(0, this.buffer.length - hold);
          this.buffer = this.buffer.slice(this.buffer.length - hold);
          break;
        }
        out += this.buffer.slice(0, open.index);
        this.buffer = this.buffer.slice(open.index + open.tag.length);
        this.state = 'THINKING';
        this.activeTag = open.tag;
        continue;
      }
      // THINKING
      const closeTag = CLOSE_FOR[this.activeTag];
        const ci = this.buffer.toLowerCase().indexOf(closeTag);
      if (ci === -1) {
        // Count everything except a possible partial close-tag suffix.
        const hold = this._prefixHold(this.buffer, [closeTag]);
        this.reasoningLength += this.buffer.length - hold;
        this.buffer = this.buffer.slice(this.buffer.length - hold);
        break;
      }
      this.reasoningLength += ci;
      this.buffer = this.buffer.slice(ci + closeTag.length);
      this.state = 'VISIBLE';
      this.activeTag = null;
      continue;
    }
    if (out) this.visibleContentLength += out.length;
    return out;
  }

  /** Flush any held-back tail at end of stream. */
  flush() {
    const rest = this.buffer;
    this.buffer = '';
    if (this.state === 'VISIBLE' && rest) {
      // A trailing partial marker is ambiguous. Fail closed instead of
      // exposing `<thi` (or a differently-cased prefix) as user text.
      const hold = this._prefixHold(rest, OPEN_TAGS);
      const visible = rest.slice(0, rest.length - hold);
      this.visibleContentLength += visible.length;
      return visible;
    } else if (this.state === 'THINKING' && rest) {
      this.reasoningLength += rest.length;
    }
    return '';
  }

  _earliest(haystack, tags) {
    let best = null;
    const lower = haystack.toLowerCase();
    for (const tag of tags) {
      const i = lower.indexOf(tag);
      if (i !== -1 && (!best || i < best.index)) best = { index: i, tag };
    }
    return best;
  }

  /** Length of the longest suffix of s that is a proper prefix of any candidate tag. */
  _prefixHold(s, candidates) {
    const maxLen = Math.max(...candidates.map((c) => c.length)) - 1;
    const maxHold = Math.min(maxLen, s.length);
    for (let hold = maxHold; hold > 0; hold--) {
      const suffix = s.slice(s.length - hold).toLowerCase();
      if (candidates.some((c) => c.startsWith(suffix))) return hold;
    }
    return 0;
  }
}

/** Wrap an async provider stream: yields only clean visible chunks. */
async function* filterVisibleStream(chunkIterator) {
  const f = new ThinkingFilter();
  for await (const chunk of chunkIterator) {
    const rawContent = chunk.content || '';
    const rawReasoning = chunk.reasoning || chunk.reasoning_content || '';
    // STREAM LAW: reasoning is metadata. Count it; emit it as `reasoning` on the
    // chunk so callers may show a thinking indicator, but never as content.
    if (rawReasoning) f.reasoningLength += String(rawReasoning).length;
    const visible = f.push(String(rawContent));
    yield {
      ...chunk,
      content: visible,
      reasoning: rawReasoning || undefined,
      reasoningLength: f.reasoningLength,
    };
  }
  const tail = f.flush();
  if (tail) yield { content: tail, reasoningLength: f.reasoningLength };
}

module.exports = { ThinkingFilter, filterVisibleStream };

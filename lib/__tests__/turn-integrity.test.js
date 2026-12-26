'use strict';
/**
 * Turn integrity — transport evidence, not text heuristics.
 *
 * The property under test: a damaged stream must never certify itself, and a
 * recovery prompt must never hand back text the model would have to repeat.
 */
const test = require('node:test');
const assert = require('node:assert');
const TI = require('../turn-integrity');

const FENCE = String.fromCharCode(96, 96, 96);
const SOURCE = [
  'Para one is complete.',
  'Para two is complete.',
  FENCE + 'js\nconst x = 1;\n' + FENCE,
  'Para three is complete.',
].join('\n\n');

function stream(text, n = 8) {
  const size = Math.ceil(text.length / n);
  const out = [];
  for (let i = 0, s = 0; s < text.length; s += size, i++) out.push({ seq: i, text: text.slice(s, s + size) });
  return out;
}
function honestEnd(chunks) {
  const t = chunks.map(c => c.text).join('');
  return { finalSequence: chunks.length - 1, byteCount: Buffer.byteLength(t, 'utf8'),
           contentHash: TI.sha(t), completionReason: 'stop' };
}
function deliver(chunks, terminator, opts = {}) {
  const s = TI.begin({ turnId: 'test', stallMs: 0, ...opts });
  chunks.forEach(c => s.chunk(c));
  if (terminator) s.end(terminator);
  return s;
}

test('an intact stream verifies and is released as canonical', () => {
  const c = stream(SOURCE);
  const r = deliver(c, honestEnd(c)).verify();
  assert.equal(r.ok, true);
  assert.equal(r.classification, TI.FAILURE_CLASS.INTACT);
  assert.equal(r.observedHash, r.declaredHash);
});

test('a missing middle chunk is proven by sequence, not by text', () => {
  const c = stream(SOURCE);
  const r = deliver(c.filter(x => x.seq !== 3), honestEnd(c)).verify();
  assert.equal(r.ok, false);
  assert.ok(r.defects.some(d => d.type === TI.DEFECTS.SEQUENCE_GAP));
  assert.equal(r.expectedNextSeq, 3);
});

test('truncation leaves no calling card but is still caught', () => {
  // The old attack appended "[TRUNCATED]" and the old detector searched for it.
  // Here the text is simply cut: only the absent terminator proves the damage.
  const c = stream(SOURCE);
  const r = deliver(c.slice(0, 4), null).verify();
  assert.equal(r.ok, false);
  assert.equal(r.terminatorPresent, false);
  assert.ok(!r.verifiedText.includes('TRUNCATED'));
  assert.ok(r.defects.some(d => d.type === TI.DEFECTS.MISSING_TERMINATOR));
});

test('a single corrupted byte is caught by hash, and the turn is not released', () => {
  const c = stream(SOURCE);
  const end = honestEnd(c);
  const damaged = c.map(o => ({ ...o }));
  damaged[2].text = damaged[2].text.slice(0, 1) + 'X' + damaged[2].text.slice(2);
  const r = deliver(damaged, end).verify();
  assert.equal(r.ok, false);
  assert.ok(r.defects.some(d => d.type === TI.DEFECTS.HASH_MISMATCH));
});

test('a duplicated chunk is dropped, never appended twice', () => {
  const c = stream(SOURCE);
  const s = deliver([...c.slice(0, 3), c[2], ...c.slice(3)], honestEnd(c));
  const r = s.verify();
  assert.ok(r.defects.some(d => d.type === TI.DEFECTS.DUPLICATE_CHUNK));
  // The duplicate must not lengthen the assembled text.
  assert.equal(s.assembled().length, SOURCE.length);
});

test('a terminator that lies about byteCount cannot certify the turn', () => {
  const c = stream(SOURCE);
  const end = honestEnd(c);
  const r = deliver(c, { ...end, byteCount: end.byteCount + 42 }).verify();
  assert.equal(r.ok, false);
  assert.ok(r.defects.some(d => d.type === TI.DEFECTS.BYTE_MISMATCH));
});

test('recovery hands back only whole semantic boundaries, never a mid-word cut', () => {
  const c = stream(SOURCE);
  const s = deliver(c.slice(0, 5), null);      // truncated mid-paragraph
  const r = s.verify();
  assert.ok(r.verifiedBoundaries > 0);
  // The verified prefix must be a real prefix of the source and end cleanly.
  assert.ok(SOURCE.startsWith(r.verifiedText));
  assert.match(r.verifiedText.trim(), /[.!?:;)\]}]$/);
  const prompt = s.recoveryPrompt('original request');
  assert.match(prompt, /Do not repeat verified text/);
  assert.ok(prompt.includes(r.verifiedText));
});

test('a gap voids the verified prefix — nothing after a hole is trusted', () => {
  const c = stream(SOURCE);
  const r = deliver(c.filter(x => x.seq !== 1), honestEnd(c)).verify();
  assert.equal(r.verifiedText, '');
  assert.equal(r.verifiedBoundaries, 0);
});

test('completion reason classifies non-transport failures distinctly', () => {
  const c = stream(SOURCE);
  const end = honestEnd(c);
  assert.equal(deliver(c, { ...end, completionReason: 'aborted' }).verify().classification,
    TI.FAILURE_CLASS.OPERATOR);
  assert.equal(deliver(c, { ...end, completionReason: 'length' }).verify().classification,
    TI.FAILURE_CLASS.CONTEXT);
  assert.equal(deliver(c, { ...end, completionReason: 'refusal' }).verify().classification,
    TI.FAILURE_CLASS.MODEL);
});

test('a stopped stream is CAUSE_UNKNOWN, not a transport accusation', () => {
  // Proven incomplete, but nothing in the record says transport did it — the
  // model may have died, the provider may have closed, the process may have
  // been killed. Claiming TRANSPORT_FAILURE here is the same over-claim as a
  // model reporting its own truncation.
  const c = stream(SOURCE);
  const r = deliver(c.slice(0, 4), null).verify();
  assert.equal(r.ok, false);
  assert.equal(r.classification, TI.FAILURE_CLASS.CAUSE_UNKNOWN);
});

test('a sequence gap or hash mismatch DOES prove transport damage', () => {
  const c = stream(SOURCE);
  const end = honestEnd(c);
  assert.equal(deliver(c.filter(x => x.seq !== 2), end).verify().classification,
    TI.FAILURE_CLASS.TRANSPORT);
  const damaged = c.map(o => ({ ...o }));
  damaged[1].text = 'X' + damaged[1].text.slice(1);
  assert.equal(deliver(damaged, end).verify().classification, TI.FAILURE_CLASS.TRANSPORT);
});

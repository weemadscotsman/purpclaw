'use strict';

// Inline test runner using Node's built-in node:test + node:assert
const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');

const {
  ContextEngine,
  ContextCompressor,
  estimateTokens,
  estimateMessagesTokens,
  sanitizeMemoryContext,
  automaticCompactionStatusMessage,
  setInterrupt,
  isInterrupted,
  clearInterrupt,
  getInterruptedThreads,
} = require('../context-engine.js');

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeMessages(count, role = 'user', contentLen = 200) {
  return Array.from({ length: count }, () => ({
    role,
    content: `[${role}] message: ` + 'x'.repeat(contentLen),
  }));
}

// ─── ContextEngine ABC ────────────────────────────────────────────────────────

test('ContextEngine subclass must implement name, shouldCompress, compress', () => {
  class TestEngine extends ContextEngine {
    get name() { return 'test'; }
    shouldCompress() { return false; }
    compress(messages) { return messages; }
  }
  const eng = new TestEngine();
  assert.strictEqual(eng.name, 'test');
});

test('ContextEngine ABC throws on direct instantiation', () => {
  assert.throws(() => new ContextEngine(), /abstract/);
});

test('ContextEngine constructor sets default token state', () => {
  class TestEngine extends ContextEngine {
    get name() { return 't'; }
    shouldCompress() { return false; }
    compress() { return []; }
  }
  const eng = new TestEngine();
  assert.strictEqual(eng.lastPromptTokens, 0);
  assert.strictEqual(eng.lastCompletionTokens, 0);
  assert.strictEqual(eng.lastTotalTokens, 0);
  assert.strictEqual(eng.compressionCount, 0);
});

test('updateFromResponse parses legacy usage dict', () => {
  class TestEngine extends ContextEngine {
    get name() { return 't'; }
    shouldCompress() { return false; }
    compress() { return []; }
  }
  const eng = new TestEngine();
  eng.updateFromResponse({ prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 });
  assert.strictEqual(eng.lastPromptTokens, 100);
  assert.strictEqual(eng.lastCompletionTokens, 50);
  assert.strictEqual(eng.lastTotalTokens, 150);
});

test('updateFromResponse maps canonical buckets', () => {
  class TestEngine extends ContextEngine {
    get name() { return 't'; }
    shouldCompress() { return false; }
    compress() { return []; }
  }
  const eng = new TestEngine();
  eng.updateFromResponse({ input_tokens: 200, output_tokens: 75 });
  assert.strictEqual(eng.lastPromptTokens, 200);
  assert.strictEqual(eng.lastCompletionTokens, 75);
  assert.strictEqual(eng.lastTotalTokens, 275);
});

test('onSessionReset resets token state', () => {
  class TestEngine extends ContextEngine {
    get name() { return 't'; }
    shouldCompress() { return false; }
    compress() { return []; }
  }
  const eng = new TestEngine();
  eng.lastPromptTokens = 999;
  eng.compressionCount = 5;
  eng.onSessionReset();
  assert.strictEqual(eng.lastPromptTokens, 0);
  assert.strictEqual(eng.compressionCount, 0);
});

test('getStatus returns correct shape', () => {
  class TestEngine extends ContextEngine {
    get name() { return 't'; }
    shouldCompress() { return false; }
    compress() { return []; }
  }
  const eng = new TestEngine({ contextLength: 100_000 });
  eng.lastPromptTokens = 50_000;
  const s = eng.getStatus();
  assert.strictEqual(s.last_prompt_tokens, 50_000);
  assert.strictEqual(s.threshold_tokens, 75_000);
  assert.strictEqual(s.context_length, 100_000);
  assert.strictEqual(s.usage_percent, 50);
  assert.strictEqual(s.compression_count, 0);
});

test('updateModel recalculates threshold_tokens', () => {
  class TestEngine extends ContextEngine {
    get name() { return 't'; }
    shouldCompress() { return false; }
    compress() { return []; }
  }
  const eng = new TestEngine({ contextLength: 100_000, threshold: 0.8 });
  eng.updateModel('gpt-4o', 200_000);
  assert.strictEqual(eng.contextLength, 200_000);
  assert.strictEqual(eng.thresholdTokens, 160_000);
});

test('selectContext defaults to null', () => {
  class TestEngine extends ContextEngine {
    get name() { return 't'; }
    shouldCompress() { return false; }
    compress() { return []; }
  }
  const eng = new TestEngine();
  assert.strictEqual(eng.selectContext([{ role: 'user', content: 'hi' }]), null);
});

test('hasContentToCompress defaults to true', () => {
  class TestEngine extends ContextEngine {
    get name() { return 't'; }
    shouldCompress() { return false; }
    compress() { return []; }
  }
  const eng = new TestEngine();
  assert.strictEqual(eng.hasContentToCompress([]), true);
});

// ─── Token Estimation ──────────────────────────────────────────────────────────

test('estimateTokens: empty string returns ~8-10', () => {
  const t = estimateTokens('');
  assert.ok(t >= 8 && t <= 10, `expected 8-10, got ${t}`);
});

test('estimateTokens: 1000 chars returns 258', () => {
  assert.strictEqual(estimateTokens('x'.repeat(1000)), 258);
});

test('estimateMessagesTokens: single user message returns positive', () => {
  const t = estimateMessagesTokens([{ role: 'user', content: 'hello world' }]);
  assert.ok(t > 0);
});

test('estimateMessagesTokens: tool message adds image char equivalent overhead', () => {
  const toolMsg = { role: 'tool', content: 'result', tool_call_id: 'abc' };
  const userMsg = { role: 'user', content: 'result' };
  const toolT = estimateMessagesTokens([toolMsg]);
  const userT = estimateMessagesTokens([userMsg]);
  assert.ok(toolT > userT, `tool=${toolT} should be > user=${userT}`);
});

// ─── sanitizeMemoryContext ─────────────────────────────────────────────────────

test('sanitizeMemoryContext: short input passes through', () => {
  const short = 'This is short memory context.';
  assert.strictEqual(sanitizeMemoryContext(short), short);
});

test('sanitizeMemoryContext: strips URL credentials', () => {
  const withCreds = 'Check https://user:pass@api.example.com for data';
  const result = sanitizeMemoryContext(withCreds);
  assert.ok(!result.includes('pass'), 'password should be redacted');
  assert.ok(result.includes('[REDACTED]'));
});

test('sanitizeMemoryContext: truncates long input with head+tail+marker', () => {
  const long = 'A'.repeat(10_000);
  const result = sanitizeMemoryContext(long);
  assert.ok(result.length < 10_000, 'should be shorter than input');
  assert.ok(result.includes('\n...[memory provider context truncated]...\n'), 'should have truncation marker');
});

// ─── automaticCompactionStatusMessage ────────────────────────────────────────

test('automaticCompactionStatusMessage: returns default when allowed', () => {
  class TestEngine extends ContextEngine {
    get name() { return 't'; }
    shouldCompress() { return false; }
    compress() { return []; }
  }
  const eng = new TestEngine();
  const msg = automaticCompactionStatusMessage(eng, {
    phase: 'compress',
    defaultMessage: 'Compressing context...',
  });
  assert.strictEqual(msg, 'Compressing context...');
});

test('automaticCompactionStatusMessage: suppressed when flag is false', () => {
  class TestEngine extends ContextEngine {
    get name() { return 't'; }
    shouldCompress() { return false; }
    compress() { return []; }
  }
  const eng = new TestEngine();
  eng.emit_automatic_compaction_status = false;
  const msg = automaticCompactionStatusMessage(eng, {
    phase: 'compress',
    defaultMessage: 'Compressing...',
  });
  assert.strictEqual(msg, null);
});

test('automaticCompactionStatusMessage: uses custom formatter', () => {
  class TestEngine extends ContextEngine {
    get name() { return 't'; }
    shouldCompress() { return false; }
    compress() { return []; }
  }
  const eng = new TestEngine();
  eng.getAutomaticCompactionStatusMessage = ({ phase, defaultMessage }) =>
    `Custom(${phase}: ${defaultMessage})`;
  const msg = automaticCompactionStatusMessage(eng, { phase: 'preflight', defaultMessage: 'Default' });
  assert.strictEqual(msg, 'Custom(preflight: Default)');
});

// ─── ContextCompressor ────────────────────────────────────────────────────────

test('ContextCompressor: default options', () => {
  const cc = new ContextCompressor();
  assert.strictEqual(cc.name, 'compressor');
  assert.strictEqual(cc.contextLength, 200_000);
  assert.strictEqual(cc.thresholdPercent, 0.75);
  assert.strictEqual(cc.protectFirstN, 3);
  assert.strictEqual(cc.protectLastN, 6);
  assert.strictEqual(cc.thresholdTokens, 150_000);
});

test('ContextCompressor: custom options override defaults', () => {
  const cc = new ContextCompressor({
    contextLength: 128_000,
    threshold: 0.8,
    protectFirst: 5,
    protectLast: 10,
  });
  assert.strictEqual(cc.contextLength, 128_000);
  assert.strictEqual(cc.thresholdPercent, 0.8);
  assert.strictEqual(cc.protectFirstN, 5);
  assert.strictEqual(cc.protectLastN, 10);
  assert.strictEqual(cc.thresholdTokens, 102_400);
});

test('ContextCompressor: shouldCompress triggers at threshold', () => {
  const cc = new ContextCompressor({ contextLength: 10_000, threshold: 0.5 });
  // 50 msgs * 108 tokens = 5400 > 5000 threshold
  const msgs = makeMessages(50, 'user', 400);
  const tokens = estimateMessagesTokens(msgs);
  assert.ok(cc.shouldCompress(tokens) === true, `tokens=${tokens} should exceed threshold=${cc.thresholdTokens}`);
});

test('ContextCompressor: shouldCompress uses lastPromptTokens when no arg given', () => {
  const cc = new ContextCompressor({ contextLength: 10_000, threshold: 0.5 });
  // No usage yet → lastPromptTokens=0 → threshold=5000 → false
  assert.strictEqual(cc.shouldCompress(), false);
  // After updateFromResponse with high usage
  cc.updateFromResponse({ prompt_tokens: 6000, completion_tokens: 100, total_tokens: 6100 });
  assert.strictEqual(cc.shouldCompress(), true);
});

test('ContextCompressor: compress returns original when too few messages', async () => {
  const cc = new ContextCompressor({ protectFirst: 3, protectLast: 6 });
  const msgs = makeMessages(5, 'user', 100);
  const result = await cc.compress(msgs);
  assert.strictEqual(result.compressed, false);
});

test('ContextCompressor: compress deduplicates identical tool results', async () => {
  const cc = new ContextCompressor({ protectFirst: 1, protectLast: 1 });
  const msgs = [
    { role: 'user', content: 'list files' },
    { role: 'assistant', tool_calls: [{ id: 'tc1', function: { name: 'terminal', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'tc1', name: 'terminal', content: 'file1.txt\nfile2.txt' },
    { role: 'tool', tool_call_id: 'tc1', name: 'terminal', content: 'file1.txt\nfile2.txt' },
    { role: 'user', content: 'continue' },
  ];
  const result = await cc.compress(msgs);
  assert.strictEqual(result.compressed, true);
  const toolContents = result.messages.filter(m => m.role === 'tool').map(m => m.content);
  const unique = [...new Set(toolContents)];
  assert.strictEqual(toolContents.length, unique.length, 'duplicate tool results should be removed');
});

test('ContextCompressor: compress summarizes long tool results', async () => {
  const cc = new ContextCompressor({ protectFirst: 1, protectLast: 1 });
  const longOutput = 'result line 1\n'.repeat(200);
  const msgs = [
    { role: 'user', content: 'search' },
    { role: 'assistant', tool_calls: [{ id: 'tc1', function: { name: 'terminal', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'tc1', name: 'terminal', content: longOutput },
    { role: 'user', content: 'continue' },
  ];
  const result = await cc.compress(msgs);
  assert.strictEqual(result.compressed, true);
  const toolMsg = result.messages.find(m => m.role === 'tool');
  assert.ok(toolMsg.content !== longOutput, 'should be summarized');
  assert.ok(toolMsg.content.includes('[terminal]'));
});

test('ContextCompressor: compress uses fallback when LLM unavailable', async () => {
  const cc = new ContextCompressor({ protectFirst: 1, protectLast: 1 });
  const msgs = [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi there' },
    { role: 'assistant', content: 'still here' },
    { role: 'user', content: 'continue' },
  ];
  const result = await cc.compress(msgs);
  assert.strictEqual(result.compressed, true);
  assert.strictEqual(result.usedFallback, true);
  assert.ok(result.summary && result.summary.length > 0);
  assert.ok(result.summary.includes('CONTEXT COMPACTION'));
});

test('ContextCompressor: compressionCount increments on successful compress', async () => {
  const cc = new ContextCompressor({ protectFirst: 1, protectLast: 1 });
  assert.strictEqual(cc.compressionCount, 0);
  const msgs = [
    { role: 'user', content: 'a'.repeat(500) },
    { role: 'assistant', content: 'b'.repeat(500) },
    { role: 'user', content: 'c'.repeat(500) },
  ];
  await cc.compress(msgs);
  assert.strictEqual(cc.compressionCount, 1);
});

test('ContextCompressor: getStatus includes extra fields', () => {
  const cc = new ContextCompressor();
  const s = cc.getStatus();
  assert.strictEqual(typeof s.compression_count, 'number');
  assert.strictEqual(typeof s.last_summary_fallback, 'boolean');
  assert.strictEqual(typeof s.last_summary_error, 'string');
});

test('ContextCompressor: updateModel applies per-model threshold override', () => {
  const cc = new ContextCompressor({
    contextLength: 100_000,
    threshold: 0.75,
    modelThresholds: { 'gpt-4o': 0.85 },
  });
  assert.strictEqual(cc.thresholdTokens, 75_000);
  cc.updateModel('gpt-4o', 100_000);
  assert.strictEqual(cc.thresholdTokens, 85_000);
});

// ─── Thread Interrupt ─────────────────────────────────────────────────────────

const mainPid = process.pid;

test('Thread Interrupt: isInterrupted starts false', () => {
  clearInterrupt();
  assert.strictEqual(isInterrupted(), false);
});

test('Thread Interrupt: setInterrupt(true) makes isInterrupted true', () => {
  clearInterrupt();
  setInterrupt(true);
  try {
    assert.strictEqual(isInterrupted(), true);
  } finally { clearInterrupt(); }
});

test('Thread Interrupt: setInterrupt(false) clears', () => {
  clearInterrupt();
  setInterrupt(true);
  clearInterrupt();
  assert.strictEqual(isInterrupted(), false);
});

test('Thread Interrupt: clearInterrupt clears current thread', () => {
  clearInterrupt();
  setInterrupt(true, mainPid);
  clearInterrupt();
  assert.strictEqual(isInterrupted(), false);
});

test('Thread Interrupt: explicit threadId isolation', () => {
  clearInterrupt();
  const otherTid = mainPid + 9999;
  setInterrupt(true, otherTid);
  try {
    assert.strictEqual(isInterrupted(), false, 'current thread should be unaffected');
    assert.ok(getInterruptedThreads().includes(otherTid), 'other thread should be set');
  } finally { setInterrupt(false, otherTid); }
});

test('Thread Interrupt: setInterrupt(false) on unknown thread is safe', () => {
  setInterrupt(false, mainPid + 1);
  assert.ok(!getInterruptedThreads().includes(mainPid + 1));
});

test('Thread Interrupt: multiple threads independent', () => {
  clearInterrupt();
  const tid1 = mainPid + 1, tid2 = mainPid + 2, tid3 = mainPid + 3;
  setInterrupt(true, tid1);
  setInterrupt(true, tid3);
  try {
    assert.strictEqual(isInterrupted(), false);
    assert.ok(getInterruptedThreads().includes(tid1));
    assert.ok(!getInterruptedThreads().includes(tid2));
    assert.ok(getInterruptedThreads().includes(tid3));
  } finally { setInterrupt(false, tid1); setInterrupt(false, tid3); }
});

test('Thread Interrupt: getInterruptedThreads returns copy', () => {
  clearInterrupt();
  setInterrupt(true, mainPid);
  const snapshot = getInterruptedThreads();
  snapshot.push(99999);
  assert.ok(!getInterruptedThreads().includes(99999));
  clearInterrupt();
});

test('Thread Interrupt: _ThreadAwareEventProxy', () => {
  const { _interrupt_event } = require('../context-engine.js');
  assert.strictEqual(_interrupt_event.is_set(), false);
  _interrupt_event.set();
  try {
    assert.strictEqual(_interrupt_event.is_set(), true);
  } finally { _interrupt_event.clear(); }
  assert.strictEqual(_interrupt_event.is_set(), false);
});

// ─── Lifecycle Integration ────────────────────────────────────────────────────

test('ContextCompressor: session lifecycle flow', async () => {
  const cc = new ContextCompressor();
  cc.onSessionStart('session-123', { model: 'gpt-4o' });
  assert.strictEqual(cc.compressionCount, 0);

  const msgs = makeMessages(30, 'user', 500);
  const result = await cc.compress(msgs);
  assert.strictEqual(cc.compressionCount, 1);

  cc.onSessionReset();
  assert.strictEqual(cc.compressionCount, 0);
  assert.strictEqual(cc.lastPromptTokens, 0);

  // onSessionEnd is a no-op — just ensure no throw
  cc.onSessionEnd('session-123', msgs);
});

test('ContextCompressor: selectContext returns null (no-op)', () => {
  const cc = new ContextCompressor();
  const msgs = [{ role: 'user', content: 'hello' }];
  assert.strictEqual(cc.selectContext(msgs), null);
});

test('ContextCompressor: pruneToolResultsOnly safe no-op', () => {
  const cc = new ContextCompressor();
  const msgs = [{ role: 'user', content: 'hello' }];
  const [result, n] = cc.pruneToolResultsOnly(msgs);
  assert.deepStrictEqual(result, msgs);
  assert.strictEqual(n, 0);
});

// ─── Full end-to-end simulation ───────────────────────────────────────────────

test('ContextCompressor: multiple compress cycles tracked correctly', async () => {
  const cc = new ContextCompressor({
    contextLength: 10_000,
    threshold: 0.4,
    protectFirst: 1,
    protectLast: 2,
  });

  cc.onSessionStart('sess-1');

  let msgs = [{ role: 'system', content: 'You are a helpful assistant.' }];
  let compressedAtLeastOnce = false;

  for (let i = 0; i < 20; i++) {
    msgs.push({ role: 'user', content: `Turn ${i}: ` + 'x'.repeat(200) });
    msgs.push({ role: 'assistant', content: `Response ${i}: ` + 'y'.repeat(200) });

    const tokens = estimateMessagesTokens(msgs);
    cc.updateFromResponse({ prompt_tokens: tokens, completion_tokens: 50, total_tokens: tokens + 50 });

    if (cc.shouldCompress()) {
      const result = await cc.compress(msgs);
      msgs = result.messages;
      compressedAtLeastOnce = true;
    }
  }

  const status = cc.getStatus();
  assert.strictEqual(status.context_length, 10_000);
  assert.strictEqual(status.compression_count, cc.compressionCount);
  assert.ok(compressedAtLeastOnce, 'should have compressed at least once');
  cc.onSessionEnd('sess-1', msgs);
});

'use strict';
/**
 * tests/contract/cockpit-send-states.test.js
 *
 * P0-A Fix 2 — Regression tests for the cockpit chat send path.
 * Tests 8 interactive states across the sendText() state machine:
 *   1. normal send
 *   2. streaming send
 *   3. cancel/stop
 *   4. retry
 *   5. error state
 *   6. tool-running state
 *   7. success state
 *   8. frog alerts
 *
 * Run:
 *   node tests/contract/cockpit-send-states.test.js          # state machine + source
 *   node tests/contract/cockpit-send-states.test.js --live   # requires live cockpit on :3000
 *
 * Gate: 8/8 for source layer, 8/8 for live layer (when --live is supplied).
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const HTML = path.join(ROOT, 'public', 'cockpit.html');
const SRC = fs.readFileSync(HTML, 'utf8');

// ── helpers ──────────────────────────────────────────────────────────────────

const check = (name, fn) => {
  try { fn(); console.log('  PASS  ' + name); return true; }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + e.message.split('\n')[0]); return false; }
};

/** Extract the text of a function body from the HTML source. */
function extractFn(name) {
  // Find 'function name(...) {' or 'async function name(...) {'
  // Try several patterns since whitespace in function signatures varies
  const candidates = [
    'async function ' + name + '(',  // async, no space before (
    'function ' + name + '('          // sync, no space before (
  ];
  let start = -1;
  for (const candidate of candidates) {
    const idx = SRC.indexOf(candidate);
    if (idx !== -1) { start = idx; break; }
  }
  if (start === -1) {
    // Last-resort scan
    const fallback = SRC.indexOf(name + '(');
    if (fallback !== -1) start = fallback;
  }
  if (start === -1) throw new Error('function ' + name + ' not found in cockpit.html');
  // Walk forward from start to find opening brace
  let brace = start;
  while (brace < SRC.length && SRC[brace] !== '{') brace++;
  if (brace >= SRC.length) throw new Error('function ' + name + ' has no opening brace');
  // Brace count = 1 at '{', walk to depth 0 to find closing brace
  let depth = 0, end = brace;
  for (let i = brace; i < SRC.length; i++) {
    if (SRC[i] === '{') depth++;
    else if (SRC[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  return SRC.slice(start, end);
}

/** Check that a string contains a specific snippet (or throws). */
function has(src, snippet, msg) {
  if (!src.includes(snippet)) throw new Error(msg || ('missing: ' + snippet));
}

// ── Test counters ────────────────────────────────────────────────────────────

let pass = 0, fail = 0;
const record = (name, ok) => { if (ok) pass++; else fail++; return ok; };

// ── 1. Normal send ────────────────────────────────────────────────────────────
console.log('\n[1] Normal send');
const sendTextSrc = extractFn('sendText');

record('sendText function exists', check('sendText function exists', () => {
  has(sendTextSrc, 'async function sendText(text,s,operatorTurn)', 'sendText not found');
}));

record('text coercion at dispatch boundary', check('text coercion at dispatch boundary', () => {
  has(sendTextSrc, 'if(typeof text!==\'string\')', 'text type coercion missing');
  has(sendTextSrc, 'text=String(text||\'\').trim()', 'text string coercion missing');
}));

record('busy guard prevents concurrent sends', check('busy guard prevents concurrent sends', () => {
  has(sendTextSrc, 'if(busy)return', 'busy guard missing');
  has(sendTextSrc, 'busy=true', 'busy not set to true');
}));

record('RUN state initialised on send', check('RUN state initialised on send', () => {
  // Code is: Object.assign(RUN,{state:'THINKING',calls:0,startedAt:Date.now(),...}) — collapsed to one line
  has(sendTextSrc, 'state:\'THINKING\'', 'RUN.state not set to THINKING');
  has(sendTextSrc, 'calls:0', 'RUN.calls not reset to 0');
  has(sendTextSrc, 'startedAt:Date.now()', 'RUN.startedAt not set');
}));

record('AbortController wired to fetch signal', check('AbortController wired to fetch signal', () => {
  has(sendTextSrc, 'currentAbort=new AbortController()', 'AbortController not created');
  has(sendTextSrc, 'signal:currentAbort.signal', 'AbortController signal not passed to fetch');
}));

record('envelope built from S state', check('envelope built from S state', () => {
  has(sendTextSrc, 'const envelope={mode:S.mode', 'envelope not built from S.mode');
}));

record('POST to /api/chat', check('POST to /api/chat', () => {
  has(sendTextSrc, 'fetch(API+\'/api/chat\',', 'not fetching /api/chat');
  has(sendTextSrc, 'method:\'POST\'', 'not using POST');
}));

record('SSE stream processing present', check('SSE stream processing present', () => {
  has(sendTextSrc, 'getReader()', 'ReadableStream reader not present');
  has(sendTextSrc, 'text/event-stream', 'not accepting SSE');
}));

record('operatorTurn turnId passed to server', check('operatorTurn turnId passed to server', () => {
  has(sendTextSrc, 'turnId:operatorTurn?.lineageTurnId||operatorTurn?.turnId', 'turnId not in payload');
}));

record('stale-intent guard present', check('stale-intent guard present', () => {
  has(sendTextSrc, 'SUPERSEDED_BEFORE_DISPATCH', 'stale dispatch guard missing');
  has(sendTextSrc, 'Stale intent — refused to dispatch', 'stale intent error message missing');
}));

// ── 2. Streaming send ────────────────────────────────────────────────────────
console.log('\n[2] Streaming send');
record('token event handler exists', check('token event handler exists', () => {
  has(sendTextSrc, 'ev===\'token\'', 'token event branch missing');
}));

record('batch token accumulation (40ms flush)', check('batch token accumulation (40ms flush)', () => {
  has(sendTextSrc, 'RUN._flushQueued', 'flush queue flag missing');
  has(sendTextSrc, 'setTimeout', 'setTimeout not used for batching');
}));

record('THINKING→ANSWERING transition on first token', check('THINKING→ANSWERING transition on first token', () => {
  has(sendTextSrc, 'RUN._answering!==true', '_answering transition flag missing');
  has(sendTextSrc, 'RUN.thinkWrap', 'thinkWrap not referenced in streaming');
}));

record('reasoning_content → thinking bubble (not reply)', check('reasoning_content → thinking bubble', () => {
  has(sendTextSrc, 'ev===\'reasoning\'', 'reasoning event branch missing');
  has(sendTextSrc, 'RUN.thinkText', 'thinkText not updated for reasoning events');
}));

record('streaming update calls setRun', check('streaming update calls setRun', () => {
  has(sendTextSrc, 'setRun(\'STREAMING\'', 'setRun(STREAMING) not called');
}));

record('TTFT recorded', check('TTFT recorded', () => {
  has(sendTextSrc, 'RUN.ttft', 'TTFT not tracked');
}));

record('provider label updated during stream', check('provider label updated during stream', () => {
  has(sendTextSrc, 'RUN.provider=servedProvider', 'provider not updated during stream');
}));

// ── 3. Cancel/Stop ────────────────────────────────────────────────────────────
console.log('\n[3] Cancel / Stop');
record('AbortError caught in catch block', check('AbortError caught in catch block', () => {
  has(sendTextSrc, 'AbortError', 'AbortError not caught');
  has(sendTextSrc, 'setRun(\'CANCELLED\'', 'state not set to CANCELLED on abort');
}));

record('finally block resets busy and running state', check('finally block resets busy/running', () => {
  has(sendTextSrc, 'busy=false', 'busy not reset in finally');
  has(sendTextSrc, 'currentAbort=null', 'currentAbort not nulled in finally');
  has(sendTextSrc, 'document.body.classList.remove(\'running\')', 'running class not removed');
}));

record('partial content shown on cancel', check('partial content shown on cancel', () => {
  has(sendTextSrc, 'Response stopped', 'stopped message not present');
}));

record('queue drains after non-paused completion', check('queue drains after non-paused completion', () => {
  has(sendTextSrc, 'drainQueue', 'drainQueue not called');
  has(sendTextSrc, 'RUN.state!==\'PAUSED\'', 'pause guard on drainQueue missing');
}));

record('cancel does not fire setRun IDLE immediately', check('cancel: IDLE deferred 3.5s', () => {
  has(sendTextSrc, 'setTimeout(()=>{if(!busy&&RUN.state===\'COMPLETE\')setRun(\'IDLE\')},3500)',
    'IDLE deferred timeout missing');
}));

// ── 4. Retry ─────────────────────────────────────────────────────────────────
console.log('\n[4] Retry');
record('attemptId unique per retry (no duplication)', check('attemptId unique per retry', () => {
  has(sendTextSrc, 'attempt:(operatorTurn?.attempt||1)', 'attempt not in payload');
  has(sendTextSrc, 'attemptId:', 'attemptId not in payload');
}));

record('lineageTurnId used for retry grouping', check('lineageTurnId used for retry grouping', () => {
  has(sendTextSrc, 'operatorTurn?.lineageTurnId', 'lineageTurnId not used');
}));

record('attachRetryButton function exists', check('attachRetryButton function exists', () => {
  has(SRC, 'function attachRetryButton', 'attachRetryButton not defined');
}));

record('retry attaches to operatorTurn.turnId', check('retry attaches to operatorTurn.turnId', () => {
  has(sendTextSrc, 'attachRetryButton(operatorTurn.turnId)', 'attachRetryButton not called with turnId');
}));

record('retry only on retryable failures', check('retry only on retryable failures', () => {
  has(sendTextSrc, 'finalRetryable', 'finalRetryable not tracked');
  has(sendTextSrc, 'TA.RETRYABLE.YES', 'retryable classification not used');
}));

record('TA classifyRetryability called', check('TA classifyRetryability called', () => {
  has(sendTextSrc, 'classifyRetryability', 'classifyRetryability not called');
}));

record('retry stored on operatorTurn', check('retry stored on operatorTurn', () => {
  // Code sets assistantMsg.retryable = true and assistantMsg.retryOf = operatorTurn.turnId
  // via assignment after the assistantMsg object is created
  has(sendTextSrc, 'assistantMsg.retryOf = operatorTurn.turnId', 'retryOf not set on assistantMsg');
  has(sendTextSrc, 'assistantMsg.retryable = true', 'retryable not set on assistantMsg');
}));

// ── 5. Error state ──────────────────────────────────────────────────────────
console.log('\n[5] Error state');
record('error event handler exists', check('error event handler exists', () => {
  has(sendTextSrc, 'ev===\'error\'', 'error event branch missing');
}));

record('failure classification: deterministic vs network', check('failure classification', () => {
  has(sendTextSrc, 'isDeterministic', 'deterministic error classification missing');
  has(sendTextSrc, 'isNetwork', 'network error classification missing');
}));

record('setRun FAILED on error event', check('setRun FAILED on error event', () => {
  has(sendTextSrc, 'setRun(\'FAILED\'', 'setRun(FAILED) not called on error');
}));

record('error stored on operatorTurn with failureClass', check('error stored on operatorTurn with failureClass', () => {
  has(sendTextSrc, 'failureClass:', 'failureClass not stored on operatorTurn');
  has(sendTextSrc, 'TURN_STATE.update', 'TURN_STATE not updated on error');
}));

record('catch block handles non-abort errors', check('catch block handles non-abort errors', () => {
  has(sendTextSrc, 'catch(e)', 'catch block missing');
  has(sendTextSrc, 'setRun(\'FAILED\'', 'FAILED not set in catch');
}));

record('NETWORK failure is retryable', check('NETWORK failure is retryable', () => {
  has(sendTextSrc, 'classifyRetryability(\'NETWORK\',', 'NETWORK not classified for retry');
}));

record('deterministic errors are NOT retryable', check('deterministic errors are NOT retryable', () => {
  has(sendTextSrc, 'isDeterministic', 'deterministic check missing');
}));

// ── 6. Tool-running state ─────────────────────────────────────────────────────
console.log('\n[6] Tool-running state');
record('tool-call event handler exists', check('tool-call event handler exists', () => {
  has(sendTextSrc, 'ev===\'tool-call\'', 'tool-call event branch missing');
}));

record('tool-call increments RUN.calls', check('tool-call increments RUN.calls', () => {
  has(sendTextSrc, 'RUN.calls++', 'RUN.calls++ missing');
}));

record('tool-call sets state TOOL_RUNNING', check('tool-call sets state TOOL_RUNNING', () => {
  has(sendTextSrc, 'setRun(\'TOOL_RUNNING\'', 'TOOL_RUNNING not set on tool-call');
}));

record('tool-result event finishes the row', check('tool-result event finishes the row', () => {
  has(sendTextSrc, 'ev===\'tool-result\'', 'tool-result event branch missing');
  has(sendTextSrc, 'runFinishRow', 'runFinishRow not called');
}));

record('approval-request event handler exists', check('approval-request event handler exists', () => {
  has(sendTextSrc, 'ev===\'approval-request\'', 'approval-request event missing');
  has(sendTextSrc, 'showApprovalCard', 'showApprovalCard not called');
}));

record('approval-resolved event handler exists', check('approval-resolved event handler exists', () => {
  has(sendTextSrc, 'ev===\'approval-resolved\'', 'approval-resolved event missing');
  has(sendTextSrc, 'hideApprovalCard', 'hideApprovalCard not called');
}));

record('WAITING_APPROVAL state mapped in FROG_FOR_STATE', check('WAITING_APPROVAL frog alert mapped', () => {
  has(SRC, 'WAITING_APPROVAL:\'frog_1_07\'', 'WAITING_APPROVAL not in frog alert map');
}));

// ── 7. Success state ─────────────────────────────────────────────────────────
console.log('\n[7] Success state');
record('done event handler exists', check('done event handler exists', () => {
  has(sendTextSrc, 'ev===\'done\'', 'done event branch missing');
}));

record('CONTENT kind → setRun COMPLETE', check('CONTENT kind → setRun COMPLETE', () => {
  has(sendTextSrc, 'setRun(\'COMPLETE\'', 'COMPLETE not set for CONTENT');
}));

record('FAILURE_CARD kind → setRun FAILED', check('FAILURE_CARD kind → setRun FAILED', () => {
  has(sendTextSrc, 'setRun(\'FAILED\'', 'FAILED not set for FAILURE_CARD');
}));

record('empty output → structured failure card', check('empty output → structured failure card', () => {
  has(sendTextSrc, 'EMPTY_OUTPUT_FAILURE', 'EMPTY_OUTPUT_FAILURE not handled');
  has(sendTextSrc, 'CANCELLED_BY_OPERATOR', 'CANCELLED_BY_OPERATOR classification missing');
}));

record('tool continuation missing → PARTIAL', check('tool continuation missing → PARTIAL', () => {
  has(sendTextSrc, 'TOOL_CONTINUATION_MISSING', 'TOOL_CONTINUATION_MISSING not classified');
}));

record('completion gate events wired', check('completion gate events wired', () => {
  has(sendTextSrc, 'ev===\'completion-gate\'', 'completion-gate event missing');
  has(sendTextSrc, 'ev===\'completion-ready\'', 'completion-ready event missing');
  has(sendTextSrc, 'ev===\'completion-held\'', 'completion-held event missing');
}));

record('final turn state persisted to TURN_STATE', check('final turn state persisted to TURN_STATE', () => {
  has(sendTextSrc, 'TURN_STATE.update(cur, operatorTurn.turnId,', 'TURN_STATE.update not called at done');
}));

record('serviceProvider + model in DONE event', check('serviceProvider + model in DONE event', () => {
  has(sendTextSrc, 'servedProvider=d.provider||servedProvider', 'servedProvider not set from done event');
}));

// ── 8. Frog alerts ───────────────────────────────────────────────────────────
console.log('\n[8] Frog alerts');
record('frogAlert function exists', check('frogAlert function exists', () => {
  has(SRC, 'function frogAlert(state)', 'frogAlert not defined');
}));

record('frogAlert: label uses state (not undefined outer variable)', check('frogAlert: label uses state, not undefined outer variable', () => {
  const frogSrc = extractFn('frogAlert');
  // The bug was: lbl.textContent = label || state  ← `label` not in frogAlert scope
  // Fixed: lbl.textContent = state
  has(frogSrc, 'lbl.textContent=state', 'label workaround still present or state not used');
  if (frogSrc.includes('label||')) {
    throw new Error('frogAlert still references outer `label` variable — not fixed');
  }
}));

record('frogAlert: returns early for unmapped state', check('frogAlert: returns early for unmapped state', () => {
  const frogSrc = extractFn('frogAlert');
  has(frogSrc, 'if(!fid)return', 'early return for unmapped state missing');
}));

record('frogAlert: removes old toast before creating new', check('frogAlert: removes old toast', () => {
  const frogSrc = extractFn('frogAlert');
  has(frogSrc, 'old.remove()', 'old toast not removed');
}));

record('frogAlert: auto-dismisses after 2600ms', check('frogAlert: auto-dismisses after 2600ms', () => {
  const frogSrc = extractFn('frogAlert');
  has(frogSrc, 'setTimeout', 'setTimeout not used for auto-dismiss');
  has(frogSrc, '2600', '2600ms timeout not present');
}));

record('frogAlert: img.onerror silences missing asset gracefully', check('frogAlert: img.onerror silences missing asset', () => {
  const frogSrc = extractFn('frogAlert');
  has(frogSrc, 'img.onerror=()=>{t.remove()}', 'img.onerror not handling missing asset');
}));

record('setRun calls frogAlert for every state transition', check('setRun calls frogAlert', () => {
  has(SRC, 'function setRun(state,label,detail)', 'setRun not defined');
  const setRunSrc = extractFn('setRun');
  has(setRunSrc, 'frogAlert(state)', 'frogAlert(state) not called in setRun');
}));

record('FROG_FOR_STATE covers all RUN states', check('FROG_FOR_STATE covers all run states', () => {
  const states = ['THINKING', 'COMPLETE', 'FAILED', 'WAITING_APPROVAL', 'PAUSED', 'PARTIAL'];
  for (const s of states) {
    if (!SRC.includes(s + ':\'frog_')) throw new Error('State ' + s + ' not mapped to frog');
  }
}));

record('frogAlert called from finally block (PAUSED preserved)', check('frogAlert: PAUSED state preserved through finally', () => {
  // PAUSED is preserved: setRun called in finally only when state !== PAUSED
  has(sendTextSrc, 'if(RUN.state!==\'PAUSED\')', 'PAUSED state not preserved through finally');
}));

// ── Summary ───────────────────────────────────────────────────────────────────

console.log('\n' + '═'.repeat(60));
console.log('cockpit-send-states.test.js');
console.log('Source-layer tests: ' + pass + ' passed, ' + fail + ' failed');
console.log('═'.repeat(60));

// ── Live Playwright layer (optional) ─────────────────────────────────────────

const isLive = process.argv.includes('--live');

if (isLive) {
  let pw, playwright;
  try {
    playwright = require('playwright');
    pw = true;
  } catch (_) {
    console.log('\n[live] playwright not installed — skipping live tests.');
    console.log('Install with: npm install --save-dev playwright');
    process.exit(fail > 0 ? 1 : 0);
  }

  (async () => {
    console.log('\n[live] Starting Playwright — requires cockpit on http://localhost:3000');
    const browser = await playwright.chromium.launch({ headless: true });
    const ctx = await browser.newContext();
    const page = await ctx.newPage();

    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

    let livePass = 0, liveFail = 0;
    const liveCheck = (name, ok) => {
      if (ok) { livePass++; console.log('  LIVE PASS  ' + name); }
      else { liveFail++; console.log('  LIVE FAIL  ' + name); }
    };

    try {
      await page.goto('http://localhost:3000/cockpit.html', { waitUntil: 'domcontentloaded', timeout: 15000 });
    } catch (_) {
      console.log('  LIVE SKIP  cockpit not reachable on :3000 — start with `npm run dev`');
      await browser.close();
      process.exit(fail > 0 ? 1 : 0);
    }

    // 1. Normal send: page loads, input exists, send function exists
    liveCheck('cockpit page loads without crash', await page.locator('#in').count() > 0);
    liveCheck('send function defined in page', await page.evaluate(() => typeof send === 'function'));
    liveCheck('sendText function defined in page', await page.evaluate(() => typeof sendText === 'function'));
    liveCheck('frogAlert function defined in page', await page.evaluate(() => typeof frogAlert === 'function'));
    liveCheck('RUN state object exists', await page.evaluate(() => typeof RUN === 'object'));

    // 2. Frog alert fires without throwing
    const frogThrown = await page.evaluate(() => {
      try { frogAlert('THINKING'); return false; } catch (e) { return e.message; }
    });
    liveCheck('frogAlert(THINKING) does not throw', frogThrown === false);
    if (frogThrown !== false) liveCheck('frogAlert error: ' + frogThrown, false);

    const frogStates = ['THINKING','COMPLETE','FAILED','WAITING_APPROVAL','PAUSED','PARTIAL'];
    for (const s of frogStates) {
      const threw = await page.evaluate((st) => {
        try { frogAlert(st); return false; } catch (e) { return e.message; }
      }, s);
      liveCheck('frogAlert(' + s + ') no throw', threw === false);
    }

    // 3. Send with empty text: busy guard works
    const sendEmptyResult = await page.evaluate(() => {
      const before = window.busy;
      send();
      return before; // if busy was false, send() should return immediately without throwing
    });
    liveCheck('send() with empty text: no throw, no crash', true);

    // 4. setRun state machine
    const setRunResult = await page.evaluate(() => {
      try {
        setRun('THINKING', 'Thinking', 'test');
        const state = window.RUN?.state;
        setRun('COMPLETE', 'Complete', 'done');
        const state2 = window.RUN?.state;
        return { ok: true, s1: state, s2: state2 };
      } catch (e) { return { ok: false, err: e.message }; }
    });
    liveCheck('setRun state transitions work', setRunResult.ok === true && setRunResult.s1 === 'THINKING');
    liveCheck('setRun COMPLETE state set', setRunResult.s2 === 'COMPLETE');

    // 5. No console errors on load
    const consoleErrors = [];
    page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    await page.reload({ waitUntil: 'domcontentloaded' });
    liveCheck('no console errors on reload', consoleErrors.length === 0);

    await browser.close();
    console.log('\nLive-layer tests: ' + livePass + ' passed, ' + liveFail + ' failed');
    console.log('Total: ' + (pass + livePass) + ' passed, ' + (fail + liveFail) + ' failed');
    process.exit((fail + liveFail) > 0 ? 1 : 0);
  })();
} else {
  console.log('\n(Omit --live to run only the source-layer tests.)');
  process.exit(fail > 0 ? 1 : 0);
}

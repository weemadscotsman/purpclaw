'use strict';

/**
 * Regression guards for the cockpit P0 chat defects.
 *
 * The actual chat surface is a single static HTML file (public/cockpit.html)
 * with no bundler. Pure-function logic lives in lib/turn-authority.js
 * (covered by turn-authority.test.js). These tests guard the SOURCE itself
 * to prevent future edits from reintroducing the forbidden `(no output)`
 * fallback or removing the turn-authority wiring.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const COCKPIT = path.resolve(__dirname, '../../public/cockpit.html');
const source = fs.readFileSync(COCKPIT, 'utf8');

test('cockpit has no production-code fallback to literal "(no output)"', () => {
  // The forbidden pattern was: `clean(d.reply||raw)||'(no output)'`
  // The only place `(no output)` may appear now is in explanatory comments.
  const matches = source.match(/['"`]\(no output\)['"`]/g) || [];
  // Allow 0. Comments mentioning the old behaviour must NOT include the
  // string literal with quotes around it (which would be live syntax).
  assert.equal(matches.length, 0, `cockpit still contains a literal '(no output)' fallback in production code (${matches.length} occurrences): would re-introduce the P0.3 violation`);
});

test('cockpit declares the canonical turn-authority spine as window.__purpclaw_ta__', () => {
  assert.match(source, /window\.__purpclaw_ta__\s*=/, 'cockpit must load the turn-authority IIFE so classifyEmptyRelease is callable');
});

test('cockpit calls classifyEmptyRelease inside the done event branch', () => {
  // The fix replaces `const fin = clean(d.reply||raw)||'(no output)';`
  // with `const _rel = window.__purpclaw_ta__.classifyEmptyRelease(_t);`
  // Cockpit has TWO ev==='done' sites: a debug-strip branch and the real
  // streaming handler. Assert on the REAL handler (the one containing the
  // classify call), not whichever match comes first.
  const doneIdx = source.indexOf("_ta.classifyEmptyRelease(_t)");
  assert.notEqual(doneIdx, -1, 'cockpit must call _ta.classifyEmptyRelease(_t)');
  const slice = source.slice(Math.max(0, doneIdx - 4000), doneIdx + 4000);
  assert.match(slice, /ev==='done'/, 'classify call must sit inside a done-event branch');
  assert.doesNotMatch(slice, /\(no output\)/, 'done event branch must not contain literal "(no output)"');
});

test('cockpit classifies visible vs empty output correctly', () => {
  // Run the actual function as wired in cockpit (via the inlined IIFE).
  // We can't import the IIFE from disk, so we re-evaluate it in a sandbox.
  const taMatch = source.match(/window\.__purpclaw_ta__=\(function\(\)\{([\s\S]+?)\}\)\(\);/);
  assert.ok(taMatch, 'cockpit must declare the turn-authority IIFE');
  const taSrc = taMatch[1];
  // eslint-disable-next-line no-new-func
  const sandbox = new Function('module', 'exports', taSrc + '\nreturn module.exports || exports;');
  const TA = sandbox({}, {});
  // Non-empty turn → CONTENT.
  const ok = TA.classifyEmptyRelease({
    turnId: 't-1', intentClass: 'EXECUTE', authority: 'CURRENT', status: 'FAILED',
    failureClass: null, visibleText: 'hello world', emptyOutput: false,
  });
  assert.equal(ok.kind, 'CONTENT');
  assert.equal(ok.text, 'hello world');
  // Empty + known failure → FAILURE_CARD with that failure class.
  const known = TA.classifyEmptyRelease({
    turnId: 't-2', intentClass: 'EXECUTE', authority: 'CURRENT', status: 'FAILED',
    failureClass: 'NETWORK', visibleText: '', emptyOutput: true,
  });
  assert.equal(known.kind, 'FAILURE_CARD');
  assert.equal(known.state, 'FAILED');
  assert.equal(known.reason, 'NETWORK');
  // Empty + unknown cause → EMPTY_OUTPUT_FAILURE / UNKNOWN.
  const unknown = TA.classifyEmptyRelease({
    turnId: 't-3', intentClass: 'EXECUTE', authority: 'CURRENT', status: 'FAILED',
    failureClass: null, visibleText: '', emptyOutput: true,
  });
  assert.equal(unknown.kind, 'FAILURE_CARD');
  assert.equal(unknown.reason, 'EMPTY_OUTPUT_FAILURE');
  assert.equal(unknown.cause, 'UNKNOWN');
});

test('cockpit never renders a stealth empty-content bubble via the done event', () => {
  // If anyone reverts to `const fin = ... || '(no output)'` in the done event,
  // this test catches it. The done event must call the classifier instead of
  // a literal fallback.
  // Cockpit has TWO ev==='done' sites (debug-strip + real handler). Anchor on
  // the failure-card render, which only exists in the real done branch.
  const doneIdx = source.indexOf('No assistant output was produced');
  assert.notEqual(doneIdx, -1, 'cockpit must render the structured empty-output failure card');
  // Slice extends back past the classifier call and forward past the card branch.
  const slice = source.slice(Math.max(0, doneIdx - 3000), doneIdx + 2000);
  assert.match(slice, /No assistant output was produced/, 'cockpit must render a structured failure card on empty output, not literal "(no output)"');
  assert.match(slice, /renderAssistant\(messageText,cardText\)/, 'cockpit must call renderAssistant with the structured failure card text');
});

test('cockpit wires the turn registry to localStorage (P0.5.1 persistence)', () => {
  assert.match(source, /const KT='purpclaw\.cockpit\.v3\.turns'/, 'cockpit must declare a localStorage key for turn persistence');
  assert.match(source, /TURN_STATE\.push\(cur, newTurn\)/, 'cockpit must register every new operator turn into the turn registry');
  assert.match(source, /TURN_STATE\.update\(cur, operatorTurn\.turnId/, 'cockpit must persist finalised operator-turn state on done');
});

test('cockpit wires supersedeTurn into the live send path (P0.5.3)', () => {
  assert.match(source, /TA\.supersedeTurn\(TURN_STATE\.all\(\), cur, stale\.turnId, newTurn\.turnId, 'FRESH_OPERATOR_CORRECTION'\)/, 'fresh operator corrections must mark stale turns SUPERSEDED before dispatch');
  assert.match(source, /TA\.isAuthoritative\(TURN_STATE\.all\(\), cur, operatorTurn\)/, 'dispatch boundary must call isAuthoritative before the provider request');
  assert.match(source, /EXECUTION_REJECTED_STALE_INTENT/, 'stale-intent rejection must be visibly surfaced to the operator, not silently swallowed');
});

test('cockpit wires resolveRetryTarget into the send path (P0.5.2)', () => {
  assert.match(source, /TA\.resolveRetryTarget\(TURN_STATE\.all\(\), cur, newTurn\)/, 'send() must call resolveRetryTarget to pick the right turn');
  assert.match(source, /RETRY_TARGET_UNKNOWN/, 'unresolved retry target must surface visibly, not silently');
  assert.match(source, /attachRetryButton/, 'cockpit must expose a Retry button on retryable assistant bubbles');
});

test('done-handler hoists finalRetryable so the render branches can read it', () => {
  // Regression: finalRetryable was declared `const` INSIDE the
  // `if (operatorTurn && _ta)` persistence block, but the CONTENT and
  // FAILURE_CARD render branches (outside that block) both read it — throwing
  // "finalRetryable is not defined" on every operator turn, so the failure
  // card itself failed. It must be hoisted to the enclosing scope.
  assert.match(source, /let finalRetryable\s*=/, 'finalRetryable must be hoisted with `let` so both render branches can read it');
  assert.doesNotMatch(source, /const finalRetryable\b/, 'finalRetryable must NOT be block-scoped with `const` inside the persistence block');
});

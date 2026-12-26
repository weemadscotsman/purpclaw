'use strict';
/**
 * lib/billing-lifecycle.test.js
 * Tests PollEngine: 5s settle + 5min timeout.
 */
const {
  PollEngine,
  renderChargeOutcome,
  renderBillingError,
  BILLING_EVENT_MAP,
  BillableEvent,
} = require('./billing-lifecycle');

const PORTAL = 'https://portal.nousresearch.com';

// ── Test 1: settle at ~5 seconds ─────────────────────────────────────────────
async function test5sSettle() {
  console.log('\n=== Test 1: 5-second settle ===');
  let count = 0;

  const engine = new PollEngine({
    intervalMs: 200,
    capMs: 300_000,
  });
  let count2 = 0;
  engine.fetchStatus = async (id) => {
    count2++;
    await new Promise(r => setTimeout(r, 0));
    if (count2 >= 25) return { status: 'settled', reason: null, portalUrl: PORTAL };
    return { status: 'pending' };
  };

  const result = await engine.poll('charge-5s');

  console.log(`  Poll count: ${count2}`);
  console.log(`  Outcome:    ${result.outcome}`);
  console.log(`  Status:     ${result.status}`);
  console.log(`  Elapsed:    ${result.elapsedMs}ms`);
  const rendered = renderChargeOutcome(result.status, result.reason, { ...result, amount_usd: '50.00' });
  console.log(`  renderChargeOutcome: "${rendered}"`);

  const pass = result.outcome === 'settled' && result.elapsedMs >= 4000 && result.elapsedMs <= 7000;
  console.log(`  RESULT: ${pass ? '✅ PASS' : '❌ FAIL'}`);
  return pass;
}

// ── Test 2: 429 backoff then settle ──────────────────────────────────────────
// Backoff uses computeBackoff(retry_after): max(1, round(retry_after/60)) minutes
// We use a very small backoffMaxMs so the test runs fast.
async function test429Backoff() {
  console.log('\n=== Test 2: 429 backoff → settle ===');
  let pollCount = 0;

  // Patch engine with tiny backoff ceiling
  const engine = new PollEngine({
    intervalMs: 50,
    capMs: 300_000,
    backoffMaxMs: 200,  // tiny for fast test
  });
  let pc = 0;
  engine.fetchStatus = async (id) => {
    pollCount++;
    await new Promise(r => setTimeout(r, 0));
    // 2 rate-limits, then settle
    if (pollCount === 1) return { status: 429, reason: 'rate_limited', retry_after: 60, portalUrl: null };
    if (pollCount === 2) return { status: 429, reason: 'rate_limited', retry_after: 60, portalUrl: null };
    return { status: 'settled', reason: null, portalUrl: PORTAL };
  };

  const result = await engine.poll('charge-backoff');

  console.log(`  Poll count: ${pollCount}`);
  console.log(`  Outcome:    ${result.outcome}`);
  console.log(`  Elapsed:    ${result.elapsedMs}ms`);
  const pass = result.outcome === 'settled' && pollCount === 3;
  console.log(`  RESULT: ${pass ? '✅ PASS' : '❌ FAIL'}`);
  return pass;
}

// ── Test 3: 5-minute timeout (3-second proxy) ───────────────────────────────
async function test5minTimeout() {
  console.log('\n=== Test 3: 5-minute timeout (3s proxy) ===');
  let pollCount = 0;
  const PROXY_CAP_MS = 3_000;

  const engine = new PollEngine({
    intervalMs: 200,
    capMs: PROXY_CAP_MS,
  });
  engine.fetchStatus = async (id) => {
    pollCount++;
    await new Promise(r => setTimeout(r, 0));
    return { status: 'pending' };  // never settles
  };

  const result = await engine.poll('charge-timeout', { capMs: PROXY_CAP_MS });

  console.log(`  Poll count: ${pollCount}`);
  console.log(`  Outcome:    ${result.outcome}`);
  console.log(`  Status:     ${result.status}`);
  console.log(`  Elapsed:    ${result.elapsedMs}ms (cap: ${PROXY_CAP_MS}ms)`);
  const rendered = renderChargeOutcome(result.status, result.reason, { ...result, portalUrl: PORTAL });
  console.log(`  renderChargeOutcome: "${rendered}"`);

  const pass = result.outcome === 'timeout' && result.elapsedMs >= PROXY_CAP_MS && result.elapsedMs <= PROXY_CAP_MS + 500;
  console.log(`  RESULT: ${pass ? '✅ PASS' : '❌ FAIL'}`);
  return pass;
}

// ── Test 4: mid-poll revocation → unconfirmed ────────────────────────────────
async function testRevocationMidPoll() {
  console.log('\n=== Test 4: mid-poll revocation → unconfirmed ===');
  let pollCount = 0;

  const engine = new PollEngine({
    intervalMs: 100,
    capMs: 300_000,
  });
  engine.fetchStatus = async (id) => {
    pollCount++;
    await new Promise(r => setTimeout(r, 0));
    if (pollCount >= 3) return { status: 'failed', reason: 'remote_spending_revoked', portalUrl: PORTAL };
    return { status: 'pending' };
  };

  const result = await engine.poll('charge-revoked');

  console.log(`  Poll count: ${pollCount}`);
  console.log(`  Outcome:    ${result.outcome}`);
  console.log(`  Reason:     ${result.reason}`);
  const rendered = renderChargeOutcome(result.status, result.reason, result);
  console.log(`  renderChargeOutcome: "${rendered}"`);

  const pass = result.outcome === 'unconfirmed' && result.reason === 'remote_spending_revoked';
  console.log(`  RESULT: ${pass ? '✅ PASS' : '❌ FAIL'}`);
  return pass;
}

// ── Test 5: renderBillingError exact copy ───────────────────────────────────
async function testRenderBillingError() {
  console.log('\n=== Test 5: renderBillingError exact copy ===');

  const cases = [
    { input: { code: 'insufficient_scope' },                               expected: 'This needs Remote Spending allowed. Start a top-up to allow it, then retry.' },
    { input: { code: 'monthly_cap_exceeded', remainingUsd: 12.50 },        expected: '🔴 Monthly spend cap reached — $12.5 headroom left.' },
    { input: { code: 'rate_limited' },                                       expected: '🟡 Too many charges right now. This isn\'t a payment failure.' },
    { input: { code: 'stripe_unavailable' },                                expected: '🟡 Stripe is having trouble right now — try again shortly.' },
    { input: { code: 'card_declined' },                                     expected: '🔴 Your card was declined. Try another card on the portal.' },
    { input: { code: 'remote_spending_revoked' },                           expected: 'Remote spending was stopped for this terminal. Reconnect to restore — run /portal to re-authorize this terminal.' },
    { input: { code: 'no_payment_method' },                                  expected: '💳 No saved card for terminal charges yet. Set one up on the portal (one-time credit buys don\'t save a reusable card).' },
    { input: { code: 'session_revoked' },                                    expected: 'Your session was logged out. Run /portal to log in again.' },
    { input: { code: 'unknown_code', message: 'Server said foo bar' },      expected: 'Server said foo bar' },
    { input: { code: 'cli_billing_disabled' },                              expected: 'Remote spending is off for this account — a billing admin can turn it on from the portal\'s Hermes Agent page.' },
    { input: { code: 'idempotency_conflict' },                              expected: '🔴 That charge key was already used for a different amount. Start a fresh top-up.' },
  ];

  let allPass = true;
  for (const { input, expected } of cases) {
    const rendered = renderBillingError(input);
    const pass = rendered.startsWith(expected) || rendered === expected;
    console.log(`  ${pass ? '✅' : '❌'} ${input.code}: "${rendered.substring(0, 80)}${rendered.length > 80 ? '...' : ''}"`);
    if (!pass) {
      console.log(`     expected: "${expected}"`);
      allPass = false;
    }
  }
  console.log(`  RESULT: ${allPass ? '✅ PASS' : '❌ FAIL'}`);
  return allPass;
}

// ── Test 6: renderChargeOutcome all branches ──────────────────────────────────
async function testRenderChargeOutcome() {
  console.log('\n=== Test 6: renderChargeOutcome branches ===');

  const cases = [
    { status: 'settled',  reason: null,                      extras: { amount_usd: '50.00' },                expected: '✅ $50.00 added.' },
    { status: 'settled',  reason: null,                      extras: {},                                        expected: '✅ Credits added.' },
    { status: 'failed',    reason: 'authentication_required', extras: {},                                        expected: '🔴 Your bank requires verification (3DS). Complete it on the portal to finish this purchase.' },
    { status: 'failed',    reason: 'card_declined',           extras: {},                                        expected: '🔴 Your card was declined. Try another card on the portal.' },
    { status: 'failed',    reason: 'card_expired',             extras: {},                                        expected: '🔴 Your card has expired. Update it on the portal.' },
    { status: 'failed',    reason: 'processing_error',        extras: {},                                        expected: '🔴 The charge didn\'t go through (processing_error).' },
    { status: 'failed',    reason: 'unknown_reason',           extras: {},                                        expected: '🔴 The charge didn\'t go through (unknown_reason).' },
    { status: 'pending',   reason: null,                      extras: { elapsedMs: 300_001 },                  expected: '🟡 Still processing after 5 minutes' },
    { status: 'unconfirmed', reason: null,                    extras: {},                                        expected: '🟡 Your last charge\'s outcome is unconfirmed' },
  ];

  let allPass = true;
  for (const { status, reason, extras, expected } of cases) {
    const rendered = renderChargeOutcome(status, reason, extras);
    const pass = rendered && rendered.startsWith(expected);
    console.log(`  ${pass ? '✅' : '❌'} ${status}/${reason}: "${rendered}"`);
    if (!pass) {
      console.log(`     expected: "${expected}"`);
      allPass = false;
    }
  }
  console.log(`  RESULT: ${allPass ? '✅ PASS' : '❌ FAIL'}`);
  return allPass;
}

// ── Test 7: spend-gate renderBillingError wiring ──────────────────────────────
async function testSpendGateWiring() {
  console.log('\n=== Test 7: spend-gate → billing-lifecycle wiring ===');
  const { SpendGate } = require('./spend-gate');
  const gate = new SpendGate();

  const cases = [
    { err: { status: 402, error: { code: 'monthly_cap_exceeded', remainingUsd: 7.25 } }, expected: '🔴 Monthly spend cap reached — $7.25 headroom left.' },
    { err: { status: 402, error: { code: 'card_declined' } },                              expected: '🔴 Your card was declined. Try another card on the portal.' },
    { err: { status: 429, error: { code: 'rate_limited' } },                                expected: '🟡 Too many charges right now. This isn\'t a payment failure.' },
    { err: { error: { code: 'insufficient_scope' } },                                       expected: 'This needs Remote Spending allowed. Start a top-up to allow it, then retry.' },
  ];

  let allPass = true;
  for (const { err, expected } of cases) {
    const rendered = gate.renderBillingError(err);
    const pass = rendered.startsWith(expected) || rendered === expected;
    console.log(`  ${pass ? '✅' : '❌'} ${err.error.code}: "${rendered.substring(0, 80)}"`);
    if (!pass) {
      console.log(`     expected: "${expected}"`);
      allPass = false;
    }
  }
  console.log(`  RESULT: ${allPass ? '✅ PASS' : '❌ FAIL'}`);
  return allPass;
}

// ── Run all ───────────────────────────────────────────────────────────────────
async function main() {
  console.log('╔══════════════════════════════════════════╗');
  console.log('║  billing-lifecycle.js — PollEngine Test ║');
  console.log('╚══════════════════════════════════════════╝');

  const results = [
    await test5sSettle(),
    await test429Backoff(),
    await test5minTimeout(),
    await testRevocationMidPoll(),
    await testRenderBillingError(),
    await testRenderChargeOutcome(),
    await testSpendGateWiring(),
  ];

  const passed = results.filter(Boolean).length;
  const total  = results.length;
  console.log(`\n╔══════════════════════════════════════════╗`);
  console.log(`║  ${passed}/${total} tests passed                          ║`);
  console.log(`╚══════════════════════════════════════════╝`);

  process.exit(passed === total ? 0 : 1);
}

main().catch(e => { console.error(e); process.exit(1); });

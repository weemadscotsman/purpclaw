'use strict';
/**
 * lib/__tests__/onboarding-state.test.js — State machine acceptance battery.
 *
 * Uses OPENCLAUDE_CONFIG_DIR → os.tmpdir() so it never touches real <PURPCLAW_DATA>.
 * Resets the in-process cache between tests by recreating the module instance.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const TMP_BASE = path.join(os.tmpdir(), 'purpclaw-onboarding-test-' + crypto.randomUUID());
process.env.OPENCLAUDE_CONFIG_DIR = TMP_BASE;
process.env.PURPCLAW_DATA = TMP_BASE;
fs.mkdirSync(TMP_BASE, { recursive: true });

const stateMod = require('../onboarding/onboarding-state');
const { create, STATES, EDGES, SCHEMA, ALL_GATES } = stateMod;

function freshState() {
  // Wipe persisted file before each fresh() call.
  const f = path.join(TMP_BASE, 'onboarding', 'state.json');
  try { fs.unlinkSync(f); } catch (_) {}
  return create();
}

test('TEST 1: initial state is WELCOME with all gates false', () => {
  const sm = freshState();
  const s = sm.current();
  assert.equal(s.state, 'WELCOME');
  assert.equal(s.gates.G1, false);
  assert.equal(s.gates.G2, false);
  assert.equal(s.gates.G3, false);
  assert.equal(sm.isTerminal(), false);
  assert.equal(s.schemaVersion, SCHEMA);
});

test('TEST 2: every legal transition in the canonical graph is accepted', () => {
  const sm = freshState();
  const path = [
    'WELCOME','USER_PROFILE','NAME_PURPCLAW','PRIVACY_PROMISE','VAULT_INIT',
    'TVG_G1_IDENTITY','TVG_G2_RUNTIME','TVG_G3_PRIVACY',
    'HATCH_SEAL','HATCH_CELEBRATION','BIRTH_CERTIFICATE',
    'ADOPTION_CEREMONY','ADOPTION_CERTIFICATE','WELCOME_PACK','COMPLETE',
  ];
  // Gate-pass must precede the HATCH_SEAL → HATCH_CELEBRATION edge.
  for (const g of ALL_GATES) sm.gatePass(g);
  for (let i = 1; i < path.length; i++) {
    const r = sm.advance(path[i]);
    assert.equal(r.ok, true, `expected ${path[i-1]}→${path[i]} to succeed; got ${JSON.stringify(r)}`);
  }
  assert.equal(sm.isTerminal(), true);
});

test('TEST 3: illegal transition (skipping ahead) is refused with reason', () => {
  const sm = freshState();
  const r = sm.advance('HATCH_SEAL'); // jumping from WELCOME
  assert.equal(r.ok, false);
  assert.match(r.reason, /illegal transition/);
});

test('TEST 4: HATCH_SEAL → HATCH_CELEBRATION refused if any gate missing', () => {
  const sm = freshState();
  for (const s of ['WELCOME','USER_PROFILE','NAME_PURPCLAW','PRIVACY_PROMISE','VAULT_INIT',
                   'TVG_G1_IDENTITY','TVG_G2_RUNTIME','TVG_G3_PRIVACY','HATCH_SEAL']) {
    sm.advance(s);
  }
  // No gates passed yet.
  const r = sm.advance('HATCH_CELEBRATION');
  assert.equal(r.ok, false);
  assert.match(r.reason, /TVG gates not passed/);
});

test('TEST 5: HATCH_SEAL → HATCH_CELEBRATION succeeds once all 3 gates pass', () => {
  const sm = freshState();
  for (const s of ['WELCOME','USER_PROFILE','NAME_PURPCLAW','PRIVACY_PROMISE','VAULT_INIT',
                   'TVG_G1_IDENTITY','TVG_G2_RUNTIME','TVG_G3_PRIVACY','HATCH_SEAL']) {
    sm.advance(s);
  }
  sm.gatePass('G1', { detail: 'identity ok' });
  sm.gatePass('G2', { detail: 'runtime ok' });
  const r = sm.advance('HATCH_CELEBRATION');
  assert.equal(r.ok, false); // G3 still missing
  sm.gatePass('G3', { detail: 'privacy ok' });
  const r2 = sm.advance('HATCH_CELEBRATION');
  assert.equal(r2.ok, true);
});

test('TEST 6: COMPLETE is terminal — no outbound edges', () => {
  assert.deepEqual(EDGES.COMPLETE, []);
  const sm = freshState();
  for (const g of ALL_GATES) sm.gatePass(g);
  const path = ['WELCOME','USER_PROFILE','NAME_PURPCLAW','PRIVACY_PROMISE','VAULT_INIT',
                'TVG_G1_IDENTITY','TVG_G2_RUNTIME','TVG_G3_PRIVACY',
                'HATCH_SEAL','HATCH_CELEBRATION','BIRTH_CERTIFICATE',
                'ADOPTION_CEREMONY','ADOPTION_CERTIFICATE','WELCOME_PACK','COMPLETE'];
  for (let i = 1; i < path.length; i++) sm.advance(path[i]);
  const r = sm.advance('WELCOME');
  assert.equal(r.ok, false);
  assert.match(r.reason, /illegal/);
});

test('TEST 7: persistence — state survives a new instance reading the same file', () => {
  let sm = freshState();
  sm.save({ operator: { displayName: 'Eddie', alias: 'ed' } });
  sm.advance('USER_PROFILE');
  sm.advance('NAME_PURPCLAW');
  // Now drop sm and re-create from disk.
  sm = create();
  const s = sm.current();
  assert.equal(s.state, 'NAME_PURPCLAW');
  assert.equal(s.operator.displayName, 'Eddie');
  assert.equal(s.operator.alias, 'ed');
});

test('TEST 8: gate receipts are recorded with timestamps', () => {
  const sm = freshState();
  sm.gatePass('G1', { detail: 'identity' });
  sm.gatePass('G2', { detail: 'runtime' });
  sm.gatePass('G3', { detail: 'privacy' });
  const s = sm.current();
  assert.equal(s.gates.G1, true);
  assert.equal(s.gates.G2, true);
  assert.equal(s.gates.G3, true);
  assert.match(s.gatesPassedAt.G1, /^\d{4}-\d{2}-\d{2}T/);
});

test('TEST 9: events fire on transition and on gate-pass', () => {
  const sm = freshState();
  const events = [];
  sm.events().on('onboarding/state', e => events.push(e));
  sm.advance('USER_PROFILE');
  sm.gatePass('G1');
  const kinds = events.map(e => e.kind);
  assert.ok(kinds.includes('transition'));
  assert.ok(kinds.includes('gate-pass'));
});

test('TEST 10: schema migration — incompatible schemaVersion throws on load', () => {
  const file = path.join(TMP_BASE, 'onboarding', 'state.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: '99.0.0', state: 'WELCOME' }));
  assert.throws(() => create(), /unknown schemaVersion/);
});

test('TEST 11: reset() wipes the persisted state', () => {
  const sm = freshState();
  sm.advance('USER_PROFILE');
  sm.reset();
  assert.equal(sm.current().state, 'WELCOME');
  // And a fresh instance sees WELCOME too.
  const sm2 = create();
  assert.equal(sm2.current().state, 'WELCOME');
});

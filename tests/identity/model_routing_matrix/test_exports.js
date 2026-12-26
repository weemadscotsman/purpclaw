'use strict';

const path = require('path');

// Load the fixed routing matrix
const routing = require(path.join(__dirname, '..', '..', '..', 'agent_routing_matrix'));

let passed = 0;
let failed = 0;

function check(name, condition, detail) {
  if (condition) {
    passed++;
    console.log(`  PASS: ${name}`);
  } else {
    failed++;
    console.log(`  FAIL: ${name}${detail ? ' — ' + detail : ''}`);
  }
}

// ── 1. File loads ─────────────────────────────────────────────────────────
check('routing matrix loads', typeof routing === 'object', 'got ' + typeof routing);

// ── 2. modelForAgent is a function ─────────────────────────────────────────
check('modelForAgent is a function', typeof routing.modelForAgent === 'function',
  'got ' + typeof routing.modelForAgent);

// ── 3. Known agent returns non-empty {provider, model} ──────────────────────
const robot = routing.modelForAgent('robot');
check('modelForAgent("robot") returns object', robot !== null && typeof robot === 'object',
  'got ' + JSON.stringify(robot));
if (robot) {
  check('robot has provider field', typeof robot.provider === 'string' && robot.provider.length > 0,
    'provider=' + robot.provider);
  check('robot has model field', typeof robot.model === 'string' && robot.model.length > 0,
    'model=' + robot.model);
}

// duck has LONGCTX override
const duck = routing.modelForAgent('duck');
check('modelForAgent("duck") returns object', duck !== null && typeof duck === 'object',
  'got ' + JSON.stringify(duck));
if (duck) {
  check('duck has provider', typeof duck.provider === 'string' && duck.provider.length > 0,
    'provider=' + duck.provider);
}

// ghost has REVIEW override
const ghost = routing.modelForAgent('ghost');
check('modelForAgent("ghost") returns object', ghost !== null && typeof ghost === 'object',
  'got ' + JSON.stringify(ghost));

// ── 4. Unknown agent returns null ───────────────────────────────────────────
const unknown = routing.modelForAgent('nonexistent-agent-xyz');
check('modelForAgent("nonexistent-agent-xyz") returns null', unknown === null,
  'got ' + JSON.stringify(unknown));

// edge cases
const empty = routing.modelForAgent('');
check('modelForAgent("") returns null', empty === null, 'got ' + JSON.stringify(empty));

const blank = routing.modelForAgent('   ');
check('modelForAgent("   ") returns null', blank === null, 'got ' + JSON.stringify(blank));

// ── 5. No undefined leaks ──────────────────────────────────────────────────
function assertNoUndefined(val, path) {
  if (val === undefined) {
    failed++;
    console.log(`  FAIL: undefined leaked at ${path}`);
    return false;
  }
  if (val && typeof val === 'object') {
    for (const k of Object.keys(val)) {
      if (val[k] === undefined) {
        failed++;
        console.log(`  FAIL: undefined leaked at ${path}.${k}`);
        return false;
      }
    }
  }
  return true;
}

const agents = ['robot', 'duck', 'ghost', 'dragon', 'bee', 'wolf', 'spider', 'axolotl', 'owl', 'penguin'];
for (const a of agents) {
  const r = routing.modelForAgent(a);
  check(`modelForAgent("${a}") no undefined`, assertNoUndefined(r, a),
    'undefined at ' + a);
}

// ── 6. nimGuardModel is exported ──────────────────────────────────────────
check('nimGuardModel is a function', typeof routing.nimGuardModel === 'function',
  'got ' + typeof routing.nimGuardModel);

// ── 7. MODELS, DIVISION_MODEL, AGENT_MODEL exported ───────────────────────
check('MODELS exported', typeof routing.MODELS === 'object', 'got ' + typeof routing.MODELS);
check('DIVISION_MODEL exported', typeof routing.DIVISION_MODEL === 'object', 'got ' + typeof routing.DIVISION_MODEL);
check('AGENT_MODEL exported', typeof routing.AGENT_MODEL === 'object', 'got ' + typeof routing.AGENT_MODEL);

// ── Summary ─────────────────────────────────────────────────────────────────
console.log(`\nResults: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);

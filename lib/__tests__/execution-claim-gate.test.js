'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const gate = require('../execution-claim-gate');

const ev = (index, tool, kinds, extras = {}) => ({ index, tool, kinds, ok: true, noOp: false, ...extras });

test('the exact toy false-green is rejected when only read executed', () => {
  const verdict = gate.evaluate({
    prompt: 'go nuts bro',
    reply: "it's a whole particle playground now. saved as toy.html in PURPCLAW.",
    evidence: [ev(0, 'read', ['observe'])],
  });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.issues.some(x => x.code === 'MISSING_MUTATION_ACTION'));
});

test('a successful write still needs a later postcondition', () => {
  const verdict = gate.evaluate({
    prompt: 'make a toy', reply: 'I created and saved the toy.',
    evidence: [ev(0, 'write', ['mutation'])],
  });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.issues.some(x => x.code === 'MISSING_MUTATION_POSTCONDITION'));
});

test('a no-op edit is not mutation evidence', () => {
  const verdict = gate.evaluate({
    prompt: 'make a file', reply: 'Done.',
    evidence: [ev(0, 'edit', ['mutation'], { path: 'artifact.html', noOp: true })],
  });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.issues.some(x => x.code === 'MISSING_MUTATION_ACTION'));
});

test('write followed by read proves a saved-file claim', () => {
  const verdict = gate.evaluate({
    prompt: 'make a file', reply: 'I created and saved the file.',
    evidence: [
      ev(0, 'write', ['mutation'], { path: 'artifact.html' }),
      ev(1, 'read', ['observe'], { path: 'artifact.html' }),
    ],
  });
  assert.equal(verdict.ok, true);
});

test('browser observation cannot substitute for a same-path file postcondition', () => {
  const verdict = gate.evaluate({
    prompt: 'make a file', reply: 'I created and saved the file.',
    evidence: [
      ev(0, 'write', ['mutation'], { path: 'artifact.html' }),
      ev(1, 'browser_observe', ['observe']),
    ],
  });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.issues.some(x => x.code === 'MISSING_MUTATION_POSTCONDITION'));
});

test('a launch before the final mutation cannot certify the resulting artifact', () => {
  const verdict = gate.evaluate({
    prompt: 'make a toy', reply: 'The changed toy is live.',
    evidence: [
      ev(0, 'browser_open', ['launch']),
      ev(1, 'browser_observe', ['observe']),
      ev(2, 'edit', ['mutation'], { path: 'toy.html' }),
      ev(3, 'read', ['observe'], { path: 'toy.html' }),
    ],
  });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.issues.some(x => x.code === 'LAUNCH_PRECEDES_FINAL_MUTATION'));
  assert.deepEqual(gate.postconditionCalls(verdict, [
    ev(0, 'browser_open', ['launch'], { url: 'file:///project/toy.html' }),
    ev(1, 'browser_observe', ['observe']),
    ev(2, 'edit', ['mutation'], { path: 'toy.html' }),
    ev(3, 'read', ['observe'], { path: 'toy.html' }),
  ]), [
    { tool: 'browser_open', args: { url: 'file:///project/toy.html' }, id: 'completion-proof-reopen' },
    { tool: 'browser_observe', args: {}, id: 'completion-proof-browser' },
  ]);
});

test('a verified native mutation may carry its own observable postcondition', () => {
  const native = gate.evidenceEntry('capability_execute', { capability_id: 'device.bluetooth.enable' }, {
    ok: true,
    stateChanged: true,
    verified: true,
  }, 0);
  const verdict = gate.evaluate({
    prompt: 'turn bluetooth on', reply: 'I changed it and verified the result.', evidence: [native],
  });
  assert.equal(verdict.ok, true);
  assert.ok(native.kinds.includes('mutation'));
  assert.ok(native.kinds.includes('observe'));
  assert.equal(native.postcondition, true);
});

test('browser launch claim needs a later browser observation', () => {
  const failed = gate.evaluate({
    prompt: 'open the toy', reply: "It's live in your browser right now.",
    evidence: [ev(0, 'browser_open', ['launch'])],
  });
  assert.equal(failed.ok, false);
  assert.ok(failed.issues.some(x => x.code === 'MISSING_LAUNCH_POSTCONDITION'));

  const passed = gate.evaluate({
    prompt: 'open the toy', reply: "It's live in your browser right now.",
    evidence: [ev(0, 'browser_open', ['launch']), ev(1, 'browser_screenshot', ['observe'])],
  });
  assert.equal(passed.ok, true);

  const wrongSurface = gate.evaluate({
    prompt: 'open the toy', reply: "It's live in your browser right now.",
    evidence: [ev(0, 'browser_open', ['launch']), ev(1, 'read', ['observe'], { path: 'toy.html' })],
  });
  assert.equal(wrongSurface.ok, false);
  assert.ok(wrongSurface.issues.some(x => x.code === 'MISSING_LAUNCH_POSTCONDITION'));
});

test('already-installed package no-op is sufficient idempotent evidence', () => {
  const verdict = gate.evaluate({
    prompt: 'install puppeteer', reply: 'Puppeteer is installed.',
    evidence: [ev(0, 'shell', ['install', 'mutation'], { noOp: true })],
  });
  assert.equal(verdict.ok, true);
});

test('an explicit build task cannot finish with empty evidence and vague Done', () => {
  const verdict = gate.evaluate({ prompt: 'build me a particle toy', reply: 'Done.', evidence: [] });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.issues.some(x => x.code === 'MISSING_MUTATION_ACTION'));
});

test('casual discussion about what the operator built is not misclassified', () => {
  const verdict = gate.evaluate({
    prompt: 'agents and skills and i built this for you bro',
    reply: 'You built all these skills for me. Thank you.',
    evidence: [],
  });
  assert.equal(verdict.ok, true);
});

test('negative constraints never become required actions', () => {
  assert.deepEqual(gate.expectedFromPrompt('Create the page. Do not install anything.'), ['mutation']);
  assert.deepEqual(gate.expectedFromPrompt('Open the existing page without changing or installing anything.'), ['launch']);
});

test('a toy request requires both a mutation and an observed launch', () => {
  assert.deepEqual(gate.expectedFromPrompt('go make a toy'), ['mutation', 'launch']);
  const verdict = gate.evaluate({
    prompt: 'go make a toy',
    reply: 'I created and saved the toy.',
    evidence: [ev(0, 'write', ['mutation']), ev(1, 'read', ['observe'])],
  });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.issues.some(x => x.code === 'MISSING_LAUNCH_ACTION'));
});

test('opening raw JavaScript source is observation, not a runnable toy launch', () => {
  const write = gate.evidenceEntry('write', { path: 'toy.js' }, {
    ok: true, path: 'toy.js', stateChanged: true,
  }, 0);
  const read = gate.evidenceEntry('read', { path: 'toy.js' }, {
    ok: true, path: 'toy.js', content: 'console.log("toy")',
  }, 1);
  const open = gate.evidenceEntry('browser_open', { url: 'file:///E:/project/toy.js' }, {
    ok: true, url: 'file:///E:/project/toy.js',
  }, 2);
  const observe = gate.evidenceEntry('browser_observe', {}, { ok: true }, 3);
  assert.equal(open.kinds.includes('launch'), false);
  const verdict = gate.evaluate({
    prompt: 'go make a toy', reply: 'The toy is live.', evidence: [write, read, open, observe],
  });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.issues.some(issue => issue.code === 'MISSING_LAUNCH_ACTION'));
});

test('a console-only HTML page is not certified as an interactive toy', () => {
  const base = [
    ev(0, 'write', ['mutation'], { path: 'toy.html' }),
    ev(1, 'read', ['observe'], { path: 'toy.html' }),
    ev(2, 'browser_open', ['launch'], { url: 'file:///E:/project/toy.html' }),
  ];
  const empty = gate.evaluate({
    prompt: 'go make a toy', reply: 'The toy is live.',
    evidence: [...base, ev(3, 'browser_observe', ['observe'], {
      surface: { canvasCount: 0, interactiveCount: 0, visibleTextLength: 0, scriptCount: 1 },
    })],
  });
  assert.equal(empty.ok, false);
  assert.ok(empty.issues.some(issue => issue.code === 'NON_INTERACTIVE_ARTIFACT'));

  const interactive = gate.evaluate({
    prompt: 'go make a toy', reply: 'The toy is live.',
    evidence: [...base, ev(3, 'browser_observe', ['observe'], {
      surface: { canvasCount: 1, interactiveCount: 0, visibleTextLength: 0, scriptCount: 1 },
    })],
  });
  assert.equal(interactive.ok, true);
});

test('edit churn that returns to the baseline is not a net mutation', () => {
  const oldHash = 'baseline-hash';
  const verdict = gate.evaluate({
    prompt: 'go nuts bro', reply: 'The upgraded toy is live.', evidence: [
      ev(0, 'read', ['observe'], { path: 'toy.html', contentHash: oldHash }),
      ev(1, 'edit', ['mutation'], { path: 'toy.html', beforeHash: oldHash, afterHash: 'temporary-hash' }),
      ev(2, 'edit', ['mutation'], { path: 'toy.html', beforeHash: 'temporary-hash', afterHash: oldHash }),
      ev(3, 'read', ['observe'], { path: 'toy.html', contentHash: oldHash }),
      ev(4, 'browser_open', ['launch'], { url: 'file:///E:/project/toy.html' }),
      ev(5, 'browser_observe', ['observe'], { surface: { canvasCount: 1 } }),
    ],
  });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.issues.some(issue => issue.code === 'NO_NET_STATE_CHANGE'));
});

test('raw tool JSON cannot escape as the final execution answer', () => {
  const verdict = gate.evaluate({
    prompt: 'go make a toy',
    reply: 'Writing it now: {"tool":"write","args":{"path":"toy.html","content":"..."}}',
    evidence: [],
  });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.issues.some(issue => issue.code === 'UNEXECUTED_TOOL_DRAFT'));
});

test('mutation recovery directs source through write or edit instead of shell quoting', () => {
  const verdict = gate.evaluate({ prompt: 'make a toy', reply: 'Done.', evidence: [] });
  const message = gate.correctionMessage(verdict);
  assert.match(message, /write or edit tool directly/i);
  assert.match(message, /Do NOT put file content inside shell/i);
});

test('postcondition recovery observes without repeating the action', () => {
  const mutationVerdict = gate.evaluate({
    prompt: 'make a file', reply: 'Saved.',
    evidence: [ev(0, 'write', ['mutation'], { path: 'artifact.html' })],
  });
  const mutationMessage = gate.correctionMessage(mutationVerdict);
  assert.match(mutationMessage, /Do not mutate the file again/i);
  assert.match(mutationMessage, /Call read once/i);

  const launchVerdict = gate.evaluate({
    prompt: 'open the page', reply: 'It is live.',
    evidence: [ev(0, 'browser_open', ['launch'])],
  });
  const launchMessage = gate.correctionMessage(launchVerdict);
  assert.match(launchMessage, /Do not launch again/i);
  assert.match(launchMessage, /browser_observe exactly once/i);

  assert.deepEqual(gate.postconditionCalls(mutationVerdict, [
    ev(0, 'write', ['mutation'], { path: 'artifact.html' }),
  ]), [{ tool: 'read', args: { path: 'artifact.html' }, id: 'completion-proof-read' }]);
  assert.deepEqual(gate.postconditionCalls(launchVerdict, [
    ev(0, 'browser_open', ['launch']),
  ]), [{ tool: 'browser_observe', args: {}, id: 'completion-proof-browser' }]);
});

test('runtime proof injection never substitutes for a missing action', () => {
  const verdict = gate.evaluate({ prompt: 'go make a toy', reply: 'Done.', evidence: [] });
  assert.deepEqual(gate.postconditionCalls(verdict, []), []);
});

test('an authorized creative build cannot finish by asking whether to build it', () => {
  const verdict = gate.evaluate({
    prompt: 'go make a toy',
    reply: 'Want me to write it to a new filename so it sticks?',
    evidence: [
      ev(0, 'write', ['mutation'], { path: 'toy.html' }),
      ev(1, 'read', ['observe'], { path: 'toy.html' }),
      ev(2, 'browser_open', ['launch']),
      ev(3, 'browser_observe', ['observe']),
    ],
  });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.issues.some(x => x.code === 'UNNECESSARY_EXECUTION_FOLLOWUP'));
  assert.match(gate.correctionMessage(verdict), /Do not ask another question/i);
});

test('evidence entries classify native actions without trusting prose', () => {
  assert.deepEqual(gate.evidenceEntry('write', { path: 'toy.html' }, { ok: true, path: 'toy.html' }, 0).kinds, ['mutation']);
  assert.ok(gate.evidenceEntry('browser_screenshot', {}, { ok: true }, 1).kinds.includes('observe'));
  assert.ok(gate.evidenceEntry('npm_install', { package: 'x' }, { ok: true }, 2).kinds.includes('install'));
});

// ── evidence scopes: information questions are not execution orders ──────
// Regression for the "blobby toy" incident: a provenance question must not
// demand a current-run mutation, and quoted claims in questions must not
// manufacture requirements. Polite request forms remain execution orders.

test('a provenance question never requires a mutation', () => {
  assert.deepEqual(gate.expectedFromPrompt('Did you just make that blobby toy thing or was it another AI?'), []);
  assert.equal(gate.informationalIntent('Did you just make that blobby toy thing or was it another AI?'), true);
  const verdict = gate.evaluate({
    prompt: 'Did you just make that blobby toy thing or was it another AI?',
    reply: 'An earlier PurClaw run made the basic toy. The later go nuts turn did not apply its claimed upgrades.',
    evidence: [],
  });
  assert.equal(verdict.ok, true);
});

test('a quoted claim inside a question is not an instruction', () => {
  assert.deepEqual(gate.expectedFromPrompt('You said you installed Puppeteer, did you?'), []);
  const verdict = gate.evaluate({
    prompt: 'You said you installed Puppeteer, did you?',
    reply: 'An earlier turn reported installing it, but the ledger shows that install actually failed.',
    evidence: [],
  });
  assert.equal(verdict.ok, true);
});

test('an observational question answers from memory without forced tools', () => {
  const verdict = gate.evaluate({
    prompt: 'Does toy.html exist?',
    reply: 'Yes, I confirmed the file exists from the earlier mission records.',
    evidence: [],
  });
  assert.equal(verdict.ok, true);
});

test('polite request questions are still execution orders', () => {
  const expected = gate.expectedFromPrompt('Can you make a toy?');
  assert.ok(expected.includes('mutation'));
  assert.ok(expected.includes('launch'));
  assert.equal(gate.informationalIntent('Can you make a toy?'), false);
});

test('mixed prompts keep their imperative clause requirements', () => {
  const expected = gate.expectedFromPrompt('Did you make it earlier? If not, make it now.');
  assert.ok(expected.includes('mutation'));
  assert.equal(gate.informationalIntent('Did you make it earlier? If not, make it now.'), false);
});

test('informational scope still gates actions the run actually performs', () => {
  const verdict = gate.evaluate({
    prompt: 'Did you make that file earlier?',
    reply: 'I updated the file just now to check.',
    evidence: [ev(0, 'write', ['mutation'], { path: 'x.txt' })],
  });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.issues.some(x => x.code === 'MISSING_MUTATION_POSTCONDITION'));
});

test('imperative build orders keep the full current-run contract', () => {
  const verdict = gate.evaluate({
    prompt: 'Build me a toy.',
    reply: 'I made the toy. It is live in your browser now.',
    evidence: [],
  });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.issues.some(x => x.code === 'MISSING_MUTATION_ACTION'));
});

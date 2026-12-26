'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('desktop autonomy runner continues beyond its former default step count', async () => {
  const llm = require('../llm-provider');
  const computerUse = require('../runtime/computer-use');
  const originalChat = llm.chat;
  const originalMode = computerUse.mode;
  const originalExecute = computerUse.execute;
  let decisions = 0;

  llm.chat = async () => {
    decisions++;
    return { content: decisions <= 15
      ? '{"action":"click","args":{"x":1,"y":1}}'
      : '{"action":"done","args":{"summary":"finished after 15 actions"}}' };
  };
  computerUse.mode = () => 'autonomous';
  computerUse.execute = async action => action === 'screenshot' ? 'screen' : { ok: true };

  try {
    const { runBounded } = require('../runtime/autonomy-runner');
    const result = await runBounded({ goal: 'perform 15 actions and finish' });
    assert.equal(decisions, 16);
    assert.equal(result.ok, true);
    assert.equal(result.steps.length, 15);
    assert.equal(result.summary, 'finished after 15 actions');
  } finally {
    llm.chat = originalChat;
    computerUse.mode = originalMode;
    computerUse.execute = originalExecute;
  }
});

test('Forge continues beyond its former default iteration count and verifies completion', async () => {
  const { ForgeLoop } = require('../forge/loop');
  const loop = new ForgeLoop({ goal: 'continue until verified', llmClient: {} });
  const goalState = { acceptedActions: 0, verifiedArtifact: null };
  loop._observe = async () => ({ files: [], errors: [] });
  loop._plan = async () => ({ tool: { name: 'read_file' }, args: { filePath: 'goal.txt' } });
  loop._act = async () => {
    goalState.acceptedActions++;
    if (goalState.acceptedActions === 101) goalState.verifiedArtifact = 'goal.txt contains the required result';
    return { ok: true, output: goalState.verifiedArtifact || 'work continues' };
  };
  loop._extractFiles = () => [];
  loop._checkGoalMet = async () => goalState.acceptedActions >= 101
    && goalState.verifiedArtifact === 'goal.txt contains the required result';

  assert.equal(await loop._checkGoalMet(), false, 'the actual goal state is incomplete before the work runs');
  const result = await loop.run();
  assert.equal(goalState.acceptedActions, 101);
  assert.equal(goalState.verifiedArtifact, 'goal.txt contains the required result');
  assert.equal(result.status, 'COMPLETE');
  assert.equal(result.iterations, 101);
});

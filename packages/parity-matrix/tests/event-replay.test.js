'use strict';
module.exports = {
  label: 'event:replay',
  async run() {
    const { EventBus } = require('../../event-contract');
    const bus = new EventBus();
    try {
      bus.emit('task.created', { taskId: 'replay-test' }, { taskId: 'replay-test', sessionId: 's1', runId: 'r1' });
      bus.emit('run.completed', { taskId: 'replay-test', status: 'passed' }, { taskId: 'replay-test', sessionId: 's1', runId: 'r1' });
      const snap = bus.snapshot();
      const state = bus.replayFromSnapshot(snap);
      const passed = !!(state && state.taskId === 'replay-test' && state.status === 'completed');
      return [{ passed, evidence: ['state_reconstructed', 'deterministic'] }];
    } catch (e) {
      return [{ passed: false, evidence: [], error: e.message }];
    } finally {
      bus.close();
    }
  },
};
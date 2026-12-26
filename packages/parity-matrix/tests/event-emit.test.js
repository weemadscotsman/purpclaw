'use strict';
module.exports = {
  label: 'event:emit',
  async run() {
    const { EventBus } = require('../../event-contract');
    const bus = new EventBus();
    try {
      bus.emit('task.created', { taskId: 'parity-test' }, { taskId: 'parity-test', sessionId: 's1', runId: 'r1' });
      const snap = bus.snapshot();
      const passed = !!(snap && snap.sequenceNumber > 0);
      return [{ passed, evidence: ['event_recorded', 'sequence_incremented'] }];
    } catch (e) {
      return [{ passed: false, evidence: [], error: e.message }];
    } finally {
      bus.close();
    }
  },
};
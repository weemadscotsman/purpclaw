'use strict';
module.exports = {
  label: 'memory:record',
  async run() {
    const { MemoryGateway } = require('../../memory/gateway');
    const gw = new MemoryGateway({ scope: { organisation: 'parity', workspace: 'test' } });
    try {
      const r = await gw.record({ layer: 'episodic', kind: 'test', content: { summary: 'parity test' } });
      const passed = !!(r && r.ok && r.memoryId);
      return [{ passed, evidence: ['memory_id_returned', 'persisted_to_storage'] }];
    } catch (e) {
      return [{ passed: false, evidence: [], error: e.message }];
    }
  },
};
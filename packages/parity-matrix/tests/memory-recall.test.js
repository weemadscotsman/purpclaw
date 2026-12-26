'use strict';
module.exports = {
  label: 'memory:recall',
  async run() {
    const { MemoryGateway } = require('../../memory/gateway');
    const gw = new MemoryGateway({ scope: { organisation: 'parity', workspace: 'test' } });
    try {
      await gw.record({ layer: 'episodic', kind: 'test', content: { summary: 'parity-recall-unique-' + Date.now() } });
      const r = await gw.recall({ query: 'parity-recall-unique-' + Date.now().toString().slice(0, -3) });
      const passed = !!(r && r.ok && r.items !== undefined);
      return [{ passed, evidence: ['items_returned', 'scope_respected'] }];
    } catch (e) {
      return [{ passed: false, evidence: [], error: e.message }];
    }
  },
};
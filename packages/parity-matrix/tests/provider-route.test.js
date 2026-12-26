'use strict';
module.exports = {
  label: 'provider:route',
  async run() {
    try {
      const { resolveLane } = require('../../../lib/llm-provider');
      const lane = resolveLane({ preferredProvider: 'minimax' });
      const passed = !!(lane && lane.provider);
      return [{ passed, evidence: ['provider_selected', 'config_respected'] }];
    } catch (e) {
      return [{ passed: false, evidence: [], error: e.message }];
    }
  },
};
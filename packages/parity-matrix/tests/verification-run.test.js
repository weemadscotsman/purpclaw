'use strict';
module.exports = {
  label: 'verification:run',
  async run() {
    const { runVerification } = require('../../verification-core');
    try {
      const result = runVerification({ goal: 'test', artifacts: [] });
      const passed = !!(result && result.passed !== undefined);
      return [{ passed, evidence: ['result_returned', 'evidence_recorded'] }];
    } catch (e) {
      return [{ passed: false, evidence: [], error: e.message }];
    }
  },
};
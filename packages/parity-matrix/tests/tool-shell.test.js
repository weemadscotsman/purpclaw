'use strict';
module.exports = {
  label: 'tool:shell',
  async run() {
    const { execSync } = require('child_process');
    try {
      const tools = require('../../../lib/tools');
      const result = tools.shell({ command: 'echo parity-shell-test' });
      const passed = !!(result && (result.output || result.stdout || '').includes('parity-shell-test'));
      return [{ passed, evidence: ['command_executed', 'output_returned'] }];
    } catch (e) {
      return [{ passed: false, evidence: [], error: e.message }];
    }
  },
};
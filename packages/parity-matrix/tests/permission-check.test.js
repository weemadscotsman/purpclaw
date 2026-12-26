'use strict';
module.exports = {
  label: 'permission:check',
  async run() {
    const { PermissionEngine } = require('../../permissions');
    const eng = new PermissionEngine();
    try {
      const d = eng.check('filesystem', 'read', 'a.js', { sessionId: 's1', operatorId: 'op1' });
      const passed = !!(d && 'allowed' in d && 'reason' in d);
      return [{ passed, evidence: ['decision_returned', 'reason_provided'] }];
    } catch (e) {
      return [{ passed: false, evidence: [], error: e.message }];
    }
  },
};
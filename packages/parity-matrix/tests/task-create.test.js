'use strict';
module.exports = {
  label: 'task:create',
  async run() {
    const { SessionRuntime } = require('../../session-runtime');
    const os = require('os');
    const path = require('path');
    const db = path.join(os.tmpdir(), 'parity-task-create-' + Date.now() + '.db');
    process.env.PURPCLAW_SESSION_DB = db;
    try {
      const rt = new SessionRuntime();
      const sess = rt.create({ goal: 'parity test task' });
      const passed = sess && sess.id && sess.id.length > 0;
      if (passed) {
        // cleanup
        try { require('fs').unlinkSync(db); } catch {}
        delete process.env.PURPCLAW_SESSION_DB;
      }
      return [{ passed, evidence: ['session_created', 'task_id_returned'] }];
    } catch (e) {
      return [{ passed: false, evidence: [], error: e.message }];
    }
  },
};
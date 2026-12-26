'use strict';
module.exports = {
  label: 'task:branch',
  async run() {
    const { SessionRuntime } = require('../../session-runtime');
    const os = require('os');
    const path = require('path');
    const db = path.join(os.tmpdir(), 'parity-task-branch-' + Date.now() + '.db');
    process.env.PURPCLAW_SESSION_DB = db;
    try {
      const rt = new SessionRuntime();
      const parent = rt.create({ goal: 'branch test' });
      const cp = rt.checkpoint(parent.id, 'branch-here');
      const child = rt.branch(parent.id, cp.id, {});
      const passed = !!(child && child.id && child.parentSessionId === parent.id);
      try { require('fs').unlinkSync(db); } catch {}
      delete process.env.PURPCLAW_SESSION_DB;
      return [{ passed, evidence: ['child_session_created', 'parent_lineage_preserved'] }];
    } catch (e) {
      return [{ passed: false, evidence: [], error: e.message }];
    }
  },
};
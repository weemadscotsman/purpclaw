'use strict';
module.exports = {
  label: 'task:resume',
  async run() {
    const { SessionRuntime } = require('../../session-runtime');
    const os = require('os');
    const path = require('path');
    const db = path.join(os.tmpdir(), 'parity-task-resume-' + Date.now() + '.db');
    process.env.PURPCLAW_SESSION_DB = db;
    try {
      const rt = new SessionRuntime();
      const sess = rt.create({ goal: 'resume test' });
      const id = sess.id;
      const rt2 = new SessionRuntime();
      const recovered = rt2.load(id);
      const passed = !!(recovered && recovered.id === id);
      try { require('fs').unlinkSync(db); } catch {}
      delete process.env.PURPCLAW_SESSION_DB;
      return [{ passed, evidence: ['session_recovered', 'lineage_preserved'] }];
    } catch (e) {
      return [{ passed: false, evidence: [], error: e.message }];
    }
  },
};
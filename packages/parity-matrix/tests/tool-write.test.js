'use strict';
module.exports = {
  label: 'tool:write',
  async run() {
    const fs = require('fs');
    const path = require('path');
    const testFile = path.join(__dirname, '__test_fixture_write.txt');
    try {
      const tools = require('../../../lib/tools');
      const result = tools.write({ path: testFile, content: 'parity write test\n' });
      const passed = fs.existsSync(testFile) && fs.readFileSync(testFile, 'utf8').includes('parity write test');
      return [{ passed, evidence: ['file_written', 'content_verified'] }];
    } catch (e) {
      return [{ passed: false, evidence: [], error: e.message }];
    } finally {
      try { fs.unlinkSync(testFile); } catch {}
    }
  },
};
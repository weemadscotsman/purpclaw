'use strict';
module.exports = {
  label: 'tool:read',
  async run() {
    const fs = require('fs');
    const path = require('path');
    const testFile = path.join(__dirname, '__test_fixture.txt');
    fs.writeFileSync(testFile, 'parity read test\n');
    try {
      // Try lib/tools read handler
      const tools = require('../../../lib/tools');
      const result = tools.read({ path: testFile });
      const passed = !!(result && result.content && result.content.includes('parity read test'));
      return [{ passed, evidence: ['file_content_returned'] }];
    } catch (e) {
      return [{ passed: false, evidence: [], error: e.message }];
    } finally {
      try { fs.unlinkSync(testFile); } catch {}
    }
  },
};
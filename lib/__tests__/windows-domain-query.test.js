'use strict';

const assert = require('assert');
const { WindowsPCDriver } = require('../control/drivers/windows-pc');

(async () => {
  const driver = new WindowsPCDriver();
  const cases = [
    ['ui.automation.inspect_focused', {}],
    ['service.list', {}],
    ['system.registry.get_value', { path: 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion', name: 'ProductName' }],
    ['system.shell.get_association', { extension: '.txt' }],
    ['system.tasks.list', {}],
  ];

  for (const [capability, args] of cases) {
    const operation = { id: `domain-${capability}`, capability, args };
    const result = await driver.execute(operation, {});
    assert.equal(result.status, 'SUCCESS', `${capability}: ${result.error || result.failureKind || 'failed'}`);
    const verification = await driver.verify(operation, result, {});
    assert.equal(verification.passed, true, `${capability}: query did not verify`);
    assert(result.data && typeof result.data === 'object', `${capability}: missing query data`);
  }

  console.log('windows-domain-query: PASS');
})().catch(error => {
  console.error(error.stack || error.message || error);
  process.exitCode = 1;
});

'use strict';

const assert = require('assert');
const { WindowsPCDriver } = require('../control/drivers/windows-pc');

function driverWith(state, supported = true) {
  const driver = new WindowsPCDriver();
  driver.observe = async () => ({ supported, state });
  return driver;
}

async function verify(driver, capability, args, data = {}) {
  return driver.verify(
    { id: 'verification-test', capability, args },
    { status: 'SUCCESS', data },
    {},
  );
}

(async () => {
  let result = await verify(driverWith({ level: 20, muted: false }), 'audio.set_volume', { level: 20 });
  assert.equal(result.passed, true);
  assert.equal(result.proofLevel, 'BEHAVIOURAL');

  result = await verify(driverWith({ level: 42, muted: false }), 'audio.set_volume', { level: 20 });
  assert.equal(result.passed, false, 'volume stdout must not pass when observed level disagrees');

  result = await verify(driverWith({ title: 'Docs - Google Chrome', hwnd: 123 }), 'window.focus', { title: 'Chrome' });
  assert.equal(result.passed, true);

  result = await verify(driverWith({ title: 'PowerShell', hwnd: 456 }), 'window.focus', { title: 'Chrome' });
  assert.equal(result.passed, false, 'focus must prove the requested target is foreground');

  result = await verify(driverWith(null, false), 'window.focus', { title: 'Notepad' }, {
    observed: { hwnd: 789, title: 'Untitled - Notepad', foreground: true },
  });
  assert.equal(result.passed, true, 'integrated foreground observation should certify focus without a focus-stealing verifier');

  result = await verify(driverWith({ activeDevices: 0 }), 'device.bluetooth.disable', {});
  assert.equal(result.passed, true);
  result = await verify(driverWith({ activeDevices: 2 }), 'device.bluetooth.disable', {});
  assert.equal(result.passed, false, 'Bluetooth disable must not pass while active devices remain');

  result = await verify(driverWith({ paths: ['E:\\work'] }), 'filesystem.open_folder', { path: 'E:\\work' });
  assert.equal(result.passed, true);

  result = await verify(driverWith(null, false), 'keyboard.type', { text: 'hello' });
  assert.equal(result.passed, true);
  assert.equal(result.proofLevel, 'EXECUTION_ONLY');
  assert(result.warnings.length === 1, 'unobservable controls must be labelled, not silently called behavioural proof');

  result = await verify(driverWith(null, false), 'keyboard.type', { text: 'hello' }, {
    observed: { found: true, method: 'NameProperty', name: 'hello', text: 'hello' },
  });
  assert.equal(result.passed, true);
  assert.equal(result.proofLevel, 'BEHAVIOURAL');

  result = await verify(driverWith(null, false), 'keyboard.type', { text: 'hello' }, {
    observed: { found: true, method: 'ValuePattern', name: 'address bar', text: 'https://example.com' },
  });
  assert.equal(result.passed, false, 'typing must not certify when a different focused control value is observed');

  result = await verify(driverWith({}), 'process.list', {} , { processes: [], count: 0 });
  assert.equal(result.passed, true);
  assert.equal(result.proofLevel, 'OBSERVED_BY_EXECUTION');

  result = await driverWith({}).verify(
    { capability: 'audio.set_volume', args: { level: 20 } },
    { status: 'FAILURE' },
    {},
  );
  assert.equal(result.passed, false);

  console.log('windows-pc-verification: PASS');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

'use strict';

const assert = require('assert');
const { BrowserDriver } = require('../control/drivers/browser');

function sessionFixture() {
  let time = 3;
  return {
    PROFILE_DIR: 'E:\\portable\\browser-profile',
    profileInfo: () => ({ running: true }),
    open: async url => ({ url, title: 'Opened' }),
    click: async target => ({ clicked: target, by: 'selector', url: 'https://youtube.test/watch?v=1' }),
    type: async text => ({ typed: text, url: 'https://example.test' }),
    tabs: async () => ({ running: true, tabs: [{ index: 0, url: 'https://example.test' }] }),
    play: async () => ({ played: true, currentTime: time, duration: 200, url: 'https://youtube.test/watch?v=1' }),
    observe: async () => ({
      url: 'https://youtube.test/watch?v=1', title: 'Oliver Tree test fixture', elements: [], focused: null, tabs: [],
      media: { present: true, playing: true, currentTime: time++, duration: 200 },
    }),
    page: async () => ({ waitForLoadState: async () => {} }),
    close: async () => ({ closed: true }),
  };
}

(async () => {
  const driver = new BrowserDriver({ session: sessionFixture() });
  const manifest = await driver.capabilities();
  assert(manifest.capabilities.some(row => row.id === 'browser.play_first_result'));
  assert.equal(typeof driver.observe, 'function');

  let result = await driver.execute({ id: 'open', capability: 'browser.open', args: { url: 'https://example.test' } });
  assert.equal(result.status, 'SUCCESS');
  assert.equal((await driver.verify({ capability: 'browser.open', args: { url: 'https://example.test' } }, result)).passed, true);

  result = await driver.execute({ id: 'play', capability: 'browser.play', args: {} });
  assert.equal(result.status, 'SUCCESS');
  const proof = await driver.verify({ capability: 'browser.play', args: {} }, result);
  assert.equal(proof.passed, true, JSON.stringify(proof));
  assert.equal(proof.proofLevel, 'BEHAVIOURAL');

  const bad = await driver.verify(
    { capability: 'browser.play', args: {} },
    { status: 'SUCCESS', data: { played: { played: true }, first: { media: { playing: true, currentTime: 5 } }, second: { media: { playing: false, currentTime: 5 } } } },
  );
  assert.equal(bad.passed, false, 'media must be playing and advancing');

  console.log('browser driver: PASS');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

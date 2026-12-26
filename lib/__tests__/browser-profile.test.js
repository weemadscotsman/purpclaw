'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-browser-profile-'));
process.env.PURPCLAW_DATA = tempRoot;
process.env.PURPCLAW_STATE_DIR = tempRoot;
const BROWSER = require('../browser-session');

class FakePage {
  constructor() { this._url = 'about:blank'; this._closed = false; }
  isClosed() { return this._closed; }
  async goto(url) { this._url = url; }
  async bringToFront() {}
  url() { return this._url; }
  async title() { return this._url === 'about:blank' ? '' : 'Fake Page'; }
  async close() { this._closed = true; }
}

const durableCookies = new Map();
const launches = [];

class FakeContext {
  constructor(profileDir) { this.profileDir = profileDir; this._pages = []; this._closeHandlers = []; }
  pages() { return this._pages; }
  async newPage() { const page = new FakePage(); this._pages.push(page); return page; }
  on(event, fn) { if (event === 'close') this._closeHandlers.push(fn); }
  async addCookies(cookies) { durableCookies.set(this.profileDir, JSON.parse(JSON.stringify(cookies))); }
  async cookies() { return JSON.parse(JSON.stringify(durableCookies.get(this.profileDir) || [])); }
  async close() { for (const fn of this._closeHandlers) fn(); }
}

const fakePlaywright = {
  chromium: {
    async launchPersistentContext(profileDir, options) {
      launches.push({ profileDir, options });
      return new FakeContext(profileDir);
    },
  },
};

(async () => {
  const stateSentinel = path.join(tempRoot, 'state.db');
  fs.writeFileSync(stateSentinel, 'portable-conversation-state');
  BROWSER._setPlaywrightForTests(fakePlaywright);

  await BROWSER.open('example.com');
  const firstContext = await BROWSER.context();
  await firstContext.addCookies([{ name: 'login', value: 'survives', domain: 'example.com', path: '/' }]);
  await BROWSER.open('example.org', { newTab: true });
  assert.equal(launches.length, 1, 'new tab must reuse the same browser identity');
  assert.equal((await BROWSER.tabs()).tabs.length, 2);
  assert.equal(BROWSER.profileInfo().persistent, true);
  assert.equal(BROWSER.profileInfo().profileDir, path.join(tempRoot, 'browser-profile'));

  await BROWSER.close();
  await BROWSER.open('example.net');
  const secondContext = await BROWSER.context();
  const cookies = await secondContext.cookies();
  assert.equal(launches.length, 2, 'browser restart should launch a new context');
  assert.equal(launches[0].profileDir, launches[1].profileDir, 'restart must reuse the same portable profile');
  assert.equal(cookies[0].value, 'survives', 'login/session state must survive restart in the persistent profile');
  assert.equal(fs.readFileSync(stateSentinel, 'utf8'), 'portable-conversation-state', 'conversation persistence must not depend on browser storage');

  console.log('browser profile reuse: PASS');
})().finally(async () => {
  await BROWSER._resetForTests();
  const resolved = path.resolve(tempRoot);
  if (!resolved.startsWith(path.resolve(os.tmpdir()) + path.sep)) throw new Error('refusing to remove non-temp browser test directory');
  fs.rmSync(resolved, { recursive: true, force: true });
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
});

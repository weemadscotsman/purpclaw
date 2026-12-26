'use strict';

/** Canonical adapter over the existing persistent Playwright browser session. */

const fs = require('fs');
const { BaseDriver } = require('../sdk/driver');
const BROWSER = require('../../browser-session');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

class BrowserDriver extends BaseDriver {
  constructor(opts = {}) {
    super({
      id: 'browser_native',
      application: 'browser',
      surface: 'NATIVE_API',
      version: '1.0.0',
      ...opts,
    });
    this.session = opts.session || BROWSER;
    this.priority = opts.priority || 650;
  }

  async identify() {
    return { driverId: this.id, application: this.application, surface: this.surface, version: this.version, profile: this.session.PROFILE_DIR || null };
  }

  async capabilities() {
    return {
      application: this.application,
      driverId: this.id,
      capabilities: [
        { id: 'browser.open', actions: ['run'], mutating: true },
        { id: 'browser.observe', actions: ['run'], mutating: false },
        { id: 'browser.click', actions: ['run'], mutating: true },
        { id: 'browser.type', actions: ['run'], mutating: true },
        { id: 'browser.play', actions: ['run'], mutating: true },
        { id: 'browser.tabs', actions: ['run'], mutating: false },
        { id: 'browser.play_first_result', actions: ['run'], mutating: true },
      ],
    };
  }

  async health() {
    const started = Date.now();
    let pw = null;
    try { pw = require('playwright'); } catch {
      try { pw = require('playwright-core'); } catch {}
    }
    let executable = null;
    try { executable = pw && pw.chromium && pw.chromium.executablePath(); } catch {}
    const installed = !!(pw && pw.chromium && (!executable || fs.existsSync(executable)));
    return {
      driverId: this.id,
      status: installed ? 'HEALTHY' : 'UNAVAILABLE',
      applicationFound: installed,
      applicationRunning: !!(this.session.profileInfo && this.session.profileInfo().running),
      version: this.version,
      capabilityCount: 7,
      latencyMs: Date.now() - started,
      problems: installed ? [] : [{ code: 'PLAYWRIGHT_BROWSER_MISSING', detail: 'Playwright Chromium is not installed', retryable: false }],
      checkedAt: new Date().toISOString(),
    };
  }

  async preflight(operation) {
    const args = operation.args || {};
    const required = {
      'browser.open': ['url'],
      'browser.click': ['target'],
      'browser.type': ['text'],
      'browser.play_first_result': ['query'],
    }[operation.capability] || [];
    const missing = required.filter(key => args[key] === undefined || args[key] === null || args[key] === '');
    const health = await this.health();
    const problems = [
      ...missing.map(key => `missing argument: ${key}`),
      ...(health.status === 'UNAVAILABLE' ? health.problems : []),
    ];
    return { canExecute: problems.length === 0, problems, checkedAt: new Date().toISOString() };
  }

  async execute(operation) {
    const startedAt = new Date().toISOString();
    const started = Date.now();
    const args = operation.args || {};
    try {
      let data;
      switch (operation.capability) {
        case 'browser.open': data = await this.session.open(args.url, { newTab: !!args.newTab }); break;
        case 'browser.observe': data = await this.session.observe(); break;
        case 'browser.click': data = await this.session.click(args.target); break;
        case 'browser.type': data = await this.session.type(args.text, { submit: !!args.submit, selector: args.selector || null }); break;
        case 'browser.tabs': data = await this.session.tabs(); break;
        case 'browser.play': {
          const played = await this.session.play();
          const first = await this.session.observe();
          await wait(1200);
          const second = await this.session.observe();
          data = { played, first, second };
          break;
        }
        case 'browser.play_first_result': {
          const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(args.query)}`;
          const opened = await this.session.open(searchUrl, { newTab: !!args.newTab });
          if (this.session.page) await (await this.session.page()).waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
          const clicked = await this.session.click('ytd-video-renderer a#thumbnail');
          if (this.session.page) await (await this.session.page()).waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
          const played = await this.session.play();
          const first = await this.session.observe();
          await wait(1500);
          const second = await this.session.observe();
          data = { query: args.query, opened, clicked, played, first, second };
          break;
        }
        default: throw new Error(`unknown browser capability: ${operation.capability}`);
      }
      return this.ok(operation.id, { data, stateChanged: operation.capability !== 'browser.observe' && operation.capability !== 'browser.tabs', durationMs: Date.now() - started, startedAt, finishedAt: new Date().toISOString() });
    } catch (error) {
      return this.fail(operation.id, error, { durationMs: Date.now() - started, startedAt, finishedAt: new Date().toISOString() });
    }
  }

  async observe() {
    try { return { supported: true, state: await this.session.observe(), observedAt: new Date().toISOString() }; }
    catch (error) { return { supported: true, state: null, error: error.message, observedAt: new Date().toISOString() }; }
  }

  async verify(operation, result) {
    if (!result || result.status !== 'SUCCESS') return { passed: false, failedChecks: ['execution returned FAILURE'], verifiedAt: new Date().toISOString() };
    const data = result.data || {};
    let passed = false;
    let evidence = data;
    switch (operation.capability) {
      case 'browser.open':
        passed = String(data.url || '').includes(String(operation.args.url || '').replace(/^https?:\/\//, ''));
        break;
      case 'browser.observe':
        passed = typeof data.url === 'string' && Array.isArray(data.tabs);
        break;
      case 'browser.tabs':
        passed = typeof data.running === 'boolean' && Array.isArray(data.tabs);
        break;
      case 'browser.click':
        passed = !!data.clicked && !!data.url;
        break;
      case 'browser.type':
        passed = data.typed !== undefined && !!data.url;
        break;
      case 'browser.play':
      case 'browser.play_first_result': {
        const first = data.first && data.first.media || {};
        const second = data.second && data.second.media || {};
        passed = data.played && data.played.played === true && second.playing === true && Number(second.currentTime) > Number(first.currentTime);
        evidence = { played: data.played, first, second, url: data.second && data.second.url };
        break;
      }
    }
    return {
      passed,
      mode: 'QUERY_STATE',
      proofLevel: 'BEHAVIOURAL',
      evidence,
      failedChecks: passed ? [] : [`browser target state for ${operation.capability} was not observed`],
      verifiedAt: new Date().toISOString(),
    };
  }

  async recover() {
    try { await this.session.close(); return { recovered: true, action: 'closed stale browser context', attemptedAt: new Date().toISOString() }; }
    catch (error) { return { recovered: false, error: error.message, attemptedAt: new Date().toISOString() }; }
  }

  async shutdown() {
    return { ...(await this.session.close()), driverId: this.id, shutdownAt: new Date().toISOString() };
  }
}

module.exports = new BrowserDriver();
module.exports.BrowserDriver = BrowserDriver;

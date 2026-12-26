'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const preflight = require('../package-preflight');

test('runtime snapshot reports live OS and nearest project contract', () => {
  const state = preflight.runtimeSnapshot(path.resolve(__dirname, '..', '..'));
  assert.equal(state.platform, process.platform);
  assert.equal(state.node, process.versions.node);
  assert.ok(state.operatingSystem);
  assert.ok(state.manifestPath.endsWith('package.json'));
  assert.ok(state.packageManager.lockfiles.some(x => x.file === 'package-lock.json'));
});

test('package install syntax is detected without treating ordinary commands as installs', () => {
  assert.deepEqual(preflight.parsePackageCommand('npm install').manager, 'npm');
  assert.equal(preflight.parsePackageCommand('npm i zod').isInstall, true);
  assert.equal(preflight.parsePackageCommand('pnpm add zod').isInstall, true);
  assert.deepEqual(preflight.parsePackageCommand('npm install puppeteer').packages, [{ name: 'puppeteer', version: null }]);
  assert.deepEqual(preflight.parsePackageCommand('npm i @scope/pkg@2').packages, [{ name: '@scope/pkg', version: '2' }]);
  assert.equal(preflight.parsePackageCommand('node app.js').isPackageCommand, false);
});

test('install outside a package root fails before spawning a package manager', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-preflight-empty-'));
  try {
    const report = preflight.inspectPackageCommand('npm install', temp);
    assert.equal(report.allowed, false);
    assert.equal(report.code, 'PACKAGE_MANIFEST_NOT_FOUND');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('explicit project manager blocks a conflicting install command', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-preflight-pm-'));
  try {
    fs.writeFileSync(path.join(temp, 'package.json'), JSON.stringify({ name: 'fixture', packageManager: 'pnpm@9.0.0' }));
    fs.writeFileSync(path.join(temp, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    const report = preflight.inspectPackageCommand('npm install', temp);
    assert.equal(report.allowed, false);
    assert.equal(report.code, 'PACKAGE_MANAGER_MISMATCH');

    const tools = require('../tools');
    const result = await tools.invoke('shell', { command: 'npm install', cwd: temp });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'PACKAGE_MANAGER_MISMATCH');
    assert.match(result.error, /owned by pnpm/i);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('declared installed dependency is an idempotent shell no-op', async () => {
  const root = path.resolve(__dirname, '..', '..');
  const report = preflight.inspectPackageCommand('npm install puppeteer', root);
  assert.equal(report.noOp, true);
  assert.equal(report.code, 'PACKAGE_ALREADY_INSTALLED');
  assert.equal(report.packageStates[0].declared, true);
  assert.equal(report.packageStates[0].installed, true);

  const tools = require('../tools');
  const started = Date.now();
  const result = await tools.invoke('shell', { command: 'npm install puppeteer', cwd: root, timeout: 15_000 });
  assert.equal(result.ok, true);
  assert.equal(result.noOp, true);
  assert.equal(result.code, 0);
  assert.ok(Date.now() - started < 2_000, 'no-op must not spawn npm');
});

test('agent prompt makes native capability and package preflight order explicit', () => {
  const { buildSystemPrompt } = require('../agent-loop');
  const prompt = buildSystemPrompt({ cwd: path.resolve(__dirname, '..', '..') });
  assert.match(prompt, /Native workstation preflight/);
  assert.match(prompt, /capability_execute/);
  assert.match(prompt, /Never switch package managers/);
  assert.match(prompt, new RegExp(`Host OS: .*${process.platform}`));
});

test('package failures are classified into causal recovery, not blind retry', () => {
  const report = preflight.inspectPackageCommand('npm install', path.resolve(__dirname, '..', '..'));
  const advice = preflight.failureAdvice(report, 'npm ERR! code ERESOLVE\nunable to resolve dependency tree');
  assert.equal(advice.kind, 'DEPENDENCY_CONFLICT');
  assert.equal(advice.retrySameCommand, false);
  assert.match(advice.steps[0], /do not repeat/i);
  const timeout = preflight.failureAdvice(report, '', '', null);
  assert.equal(timeout.kind, 'PACKAGE_COMMAND_TIMEOUT');
});

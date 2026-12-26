'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');

test('optional heartbeat and uploader do not retain an otherwise finished process', () => {
  for (const script of [
    'require("./lib/telemetry/heartbeat").startHeartbeat({surface:"cli"});',
    'require("./lib/telemetry/uploader").startUploader({consent:{analytics:false,crashReports:false}});',
  ]) {
    const result = spawnSync(process.execPath, ['-e', script], { cwd: root, timeout: 5_000 });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0);
  }
});

test('real CLI provider status produces usable output and naturally exits', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'purp-cli-liveness-'));
  try {
    const result = spawnSync(process.execPath, ['bin/purpclaw.js', 'llm', 'status', '--json'], {
      cwd: root, timeout: 5_000, encoding: 'utf8',
      env: { ...process.env, PURPCLAW_STATE_DIR: stateDir },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0);
    const jsonStart = result.stdout.search(/^\{/m);
    assert.ok(jsonStart >= 0);
    const output = JSON.parse(result.stdout.slice(jsonStart));
    assert.ok(output.main.provider);
    assert.ok(output.main.model);
  } finally {
    assert.equal(path.dirname(path.resolve(stateDir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(stateDir).startsWith('purp-cli-liveness-'));
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

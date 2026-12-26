'use strict';

const assert = require('assert');
const ControlRouter = require('../control/router');
const { BaseDriver } = require('../control/sdk/driver');
const { ToolRuntime } = require('../tool-runtime');

class RoutedDriver extends BaseDriver {
  constructor() { super({ id: 'permission-test-native', application: 'test', surface: 'NATIVE_API' }); this.calls = 0; }
  async capabilities() { return { capabilities: ['test.mutate'] }; }
  async health() { return { status: 'HEALTHY' }; }
  async preflight() { return { canExecute: true }; }
  async execute(operation) { this.calls++; return this.ok(operation.id, { stateChanged: true }); }
  async verify() { return { passed: true, failedChecks: [] }; }
}

async function main() {
  const driver = new RoutedDriver();
  const router = new ControlRouter();
  router.register(driver);
  const routed = await router.executeCapability({
    id: 'permission-routed',
    application: 'test',
    capability: 'test.mutate',
    action: 'run',
    args: {},
    requiredPermission: 'agent-actions',
    mutatesState: true,
  }, { access: 'read-only' });
  assert.equal(routed.status, 'FAILURE');
  assert.equal(routed.failureKind, 'PERMISSION_DENIED');
  assert.equal(driver.calls, 0, 'routed driver executed before permission gate');

  const legacy = new ToolRuntime({ permissionProfile: 'workspace-read-only' });
  const denied = await legacy.invoke('write', { path: 'permission-test.txt', content: 'must not write' }, {
    permissionProfile: 'workspace-read-only',
    operatorInitiated: true,
    checkpoint: false,
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'PERMISSION_DENIED');

  console.log('permission routing: OK (routed and legacy paths both fail closed before mutation)');
}

main().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});

'use strict';

const path = require('path');
const ControlRouter = require(path.resolve(__dirname, '../../control/router/control-router'));

function assert(condition, message) {
  if (!condition) throw new Error(message || 'assertion failed');
}

function fakeDriver({ id, surface, priority = 0, execute, verify, recover }) {
  let calls = 0;
  const driver = {
    id,
    application: 'test',
    surface,
    priority,
    get calls() { return calls; },
    async capabilities() {
      return { capabilities: [{ id: 'test.operation', actions: ['run'] }] };
    },
    async health() { return { status: 'HEALTHY' }; },
    async preflight() { return { canExecute: true }; },
    async execute(operation, context) {
      calls++;
      return execute(operation, context, calls);
    },
    async verify(operation, result, context) {
      return verify ? verify(operation, result, context) : { passed: true };
    },
  };
  if (recover) driver.recover = recover;
  return driver;
}

function operation(extra = {}) {
  return {
    id: 'test-op',
    application: 'test',
    capability: 'test.operation',
    action: 'run',
    args: {},
    requiredPermission: 'review',
    ...extra,
  };
}

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    process.exitCode = 1;
    console.log(`  ✗ ${name}\n    ${error.message}`);
  }
}

console.log('\ncapability-execution.test.js\n');

(async () => {
  await test('transport failure falls back native-to-native before MCP', async () => {
    const router = new ControlRouter();
    const primary = fakeDriver({
      id: 'primary-cli', surface: 'NATIVE_CLI',
      execute: async () => ({ status: 'FAILURE', failureKind: 'TRANSPORT_FAILURE', error: 'transport down' }),
    });
    const secondary = fakeDriver({
      id: 'secondary-api', surface: 'NATIVE_API',
      execute: async () => ({ status: 'SUCCESS', data: { handled: true } }),
    });
    const mcp = fakeDriver({
      id: 'mcp-last', surface: 'MCP',
      execute: async () => ({ status: 'SUCCESS', data: { handled: true } }),
    });
    router.register(mcp).register(secondary).register(primary);
    const fallbacks = [];
    const result = await router.executeCapability(operation(), { access: 'review' }, {
      onFallback: event => fallbacks.push(event),
    });
    assert(result.status === 'SUCCESS', JSON.stringify(result));
    assert(result.driverId === 'secondary-api', `got ${result.driverId}`);
    assert(primary.calls === 1 && secondary.calls === 1, 'both native transports should be attempted once');
    assert(mcp.calls === 0, 'MCP must not run after native fallback succeeds');
    assert(result.fallbackCount === 1, `got fallbackCount=${result.fallbackCount}`);
    assert(fallbacks.length === 1 && fallbacks[0].to === 'secondary-api', 'fallback event should identify next driver');
  });

  await test('recoverable failure retries the same driver before fallback', async () => {
    const router = new ControlRouter();
    const primary = fakeDriver({
      id: 'recovering-cli', surface: 'NATIVE_CLI',
      execute: async (_op, _ctx, calls) => calls === 1
        ? { status: 'FAILURE', failureKind: 'TIMEOUT', error: 'timed out' }
        : { status: 'SUCCESS', data: { recovered: true } },
      recover: async () => ({ recovered: true }),
    });
    const weaker = fakeDriver({
      id: 'weaker-api', surface: 'NATIVE_API',
      execute: async () => ({ status: 'SUCCESS' }),
    });
    router.register(weaker).register(primary);
    const result = await router.executeCapability(operation(), { access: 'review' });
    assert(result.status === 'SUCCESS' && result.driverId === 'recovering-cli', JSON.stringify(result));
    assert(primary.calls === 2, `expected retry, got ${primary.calls} calls`);
    assert(weaker.calls === 0, 'fallback must not run after recovery succeeds');
  });

  await test('verification failure stops all fallback', async () => {
    const router = new ControlRouter();
    const primary = fakeDriver({
      id: 'lying-cli', surface: 'NATIVE_CLI',
      execute: async () => ({ status: 'SUCCESS', data: { claimed: true } }),
      verify: async () => ({ passed: false, failedChecks: ['target state unchanged'] }),
    });
    const weaker = fakeDriver({
      id: 'weaker-api', surface: 'NATIVE_API',
      execute: async () => ({ status: 'SUCCESS' }),
    });
    router.register(weaker).register(primary);
    const result = await router.executeCapability(operation(), { access: 'review' });
    assert(result.failureKind === 'VERIFICATION_FAILURE', JSON.stringify(result));
    assert(weaker.calls === 0, 'verification fraud must not trigger another transport');
  });

  await test('permission rank blocks execution before driver selection', async () => {
    const router = new ControlRouter();
    const driver = fakeDriver({
      id: 'native', surface: 'NATIVE_CLI',
      execute: async () => ({ status: 'SUCCESS' }),
    });
    router.register(driver);
    const result = await router.executeCapability(operation({ requiredPermission: 'agent-actions' }), { access: 'review' });
    assert(result.failureKind === 'PERMISSION_DENIED', JSON.stringify(result));
    assert(driver.calls === 0, 'unauthorized operation must never execute');
  });

  await test('destructive operation needs explicit confirmation at full-system', async () => {
    const router = new ControlRouter();
    const driver = fakeDriver({
      id: 'native', surface: 'NATIVE_CLI',
      execute: async () => ({ status: 'SUCCESS' }),
    });
    router.register(driver);
    const result = await router.executeCapability(operation({
      requiredPermission: 'full-system', destructive: true, confirmRequired: true,
    }), { access: 'full-system' });
    assert(result.failureKind === 'PERMISSION_DENIED', JSON.stringify(result));
    assert(driver.calls === 0, 'unconfirmed destructive operation must never execute');
  });

  await test('canonical permission gate can pass a previously approved operation', async () => {
    const router = new ControlRouter();
    const driver = fakeDriver({
      id: 'native', surface: 'NATIVE_CLI',
      execute: async () => ({ status: 'SUCCESS' }),
    });
    router.register(driver);
    const result = await router.executeCapability(operation({
      requiredPermission: 'full-system', destructive: true, confirmRequired: true,
    }), { access: 'full-system', permissionGranted: true });
    assert(result.status === 'SUCCESS', JSON.stringify(result));
    assert(result.authorization.source === 'canonical-gate');
    assert(driver.calls === 1, 'approved operation should execute exactly once');
  });

  console.log('\nDone.\n');
})();

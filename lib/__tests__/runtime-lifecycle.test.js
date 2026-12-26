'use strict';

const assert = require('assert');
const EventEmitter = require('events');
const { RuntimeLifecycle } = require('../runtime-lifecycle');
const { PurpclawSupervisor } = require('../supervisor');

async function main() {
  let launches = 0;
  let kills = 0;
  let now = 1000;
  const fakeWorker = () => {
    launches++;
    const child = new EventEmitter();
    child.pid = 4242;
    child.exitCode = null;
    child.kill = () => { kills++; child.exitCode = 0; child.emit('exit', 0); };
    return child;
  };
  const lifecycle = new RuntimeLifecycle({
    workerLauncher: fakeWorker,
    workerIdleMs: 10,
    nativeIdleMs: 10,
    clock: () => now,
  });

  assert.equal(lifecycle.status().persistentProcesses, 1);
  assert.equal(lifecycle.status().roles.Core.status, 'running');
  assert.equal(lifecycle.status().roles.Worker.status, 'standby');

  const native = await lifecycle.acquire('device.bluetooth.disable', { reason: 'test' });
  assert.equal(native.role, 'Native');
  assert.equal(lifecycle.status().roles.Native.status, 'running');
  assert.equal(launches, 0, 'native capability must not spawn a Worker');

  const workerA = await lifecycle.acquire('vision', { reason: 'test' });
  const workerB = await lifecycle.acquire('yolo', { reason: 'test' });
  assert.equal(workerA.role, 'Worker');
  assert.equal(workerB.role, 'Worker');
  assert.equal(launches, 1, 'concurrent Worker leases share one lazy process');

  workerA.release();
  workerB.release();
  native.release();
  now += 11;
  lifecycle.reapIdle(now);
  assert.equal(kills, 1, 'idle Worker is stopped');
  assert.equal(lifecycle.status().roles.Worker.status, 'standby');
  assert.equal(lifecycle.status().roles.Native.status, 'standby');

  const parity = lifecycle.parityReport();
  assert.equal(parity.canonicalPersistentProcessCount, 1);
  assert.equal(parity.capabilityCount, require('../capability-registry').list().length);
  assert(parity.legacyServices.every(service => service.shutdownAuthorized === false), 'mapping alone must never authorize legacy removal');

  const supervisor = new PurpclawSupervisor({ lifecycle });
  await supervisor.boot();
  assert.equal(supervisor.status().persistentProcesses, 1);
  assert.equal(await supervisor.startCapability('audio.set_volume', 'compat-test'), true);
  supervisor.stopCapability('audio.set_volume');
  await supervisor.shutdown();

  console.log('runtime lifecycle: OK (one Core, lazy Native, one leased Worker, idle teardown, honest parity mapping)');
}

main().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});

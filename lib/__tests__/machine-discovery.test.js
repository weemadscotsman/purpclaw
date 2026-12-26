'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const discovery = require('../machine-discovery');

function fixture(machineGuid = 'machine-a') {
  return {
    platform: 'win32',
    hostname: 'TEST-PC',
    identity: { machineGuid, systemUuid: `uuid-${machineGuid}`, biosSerial: 'bios-a', boardSerial: 'board-a' },
    windows: { caption: 'Windows 11', version: '10.0', build: '26100', architecture: '64-bit', manufacturer: 'Test', model: 'Rig' },
    powershell: {
      version: '7.5.0', edition: 'Core',
      commands: [
        { name: 'powershell.exe', source: 'C:\\Windows\\powershell.exe' },
        { name: 'Get-Service', source: 'Microsoft.PowerShell.Management' },
        { name: 'git.exe', source: 'C:\\Tools\\git.exe' },
        { name: 'node.exe', source: 'C:\\Tools\\node.exe' },
        { name: 'python.exe', source: 'C:\\Tools\\python.exe' },
        { name: 'msedge.exe', source: 'C:\\Program Files\\Edge\\msedge.exe', version: '140' },
      ],
      modules: [{ name: 'CimCmdlets', version: '7.0.0' }],
    },
    shellAssociations: [{ extension: '.html', class: 'MSEdgeHTM', openCommand: 'msedge.exe %1' }],
    installedApps: [{ name: 'Microsoft Edge', version: '140', publisher: 'Microsoft' }],
    cim: { classes: [{ name: 'WmiMonitorBrightnessMethods', namespace: 'root/wmi', available: true }] },
    hardware: {
      processors: [{ name: 'CPU', cores: 8 }], graphics: [{ name: 'GPU' }], audio: [{ name: 'Audio' }],
      networks: [{ name: 'Ethernet' }], deviceClasses: [{ class: 'Bluetooth', count: 2 }], memoryBytes: 16000000000,
    },
    permissions: { elevated: false, executionPolicies: [{ scope: 'CurrentUser', policy: 'RemoteSigned' }] },
  };
}

(async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-machine-discovery-'));
  const memoryDir = path.join(tempRoot, 'memory');
  fs.mkdirSync(memoryDir, { recursive: true });
  const memorySentinel = path.join(memoryDir, 'sentinel.jsonl');
  fs.writeFileSync(memorySentinel, '{"memory":"portable"}\n');

  try {
    const first = await discovery.discover({ runner: async () => fixture('machine-a'), dataRoot: tempRoot, now: '2026-08-20T12:00:00.000Z' });
    assert.equal(first.ok, true);
    assert(first.report.fingerprint.startsWith('machine-'));
    assert(fs.existsSync(first.snapshotPath), 'fingerprinted capability map should persist');
    assert.equal(discovery.current({ dataRoot: tempRoot }).report.fingerprint, first.report.fingerprint);
    assert.equal(fs.readFileSync(memorySentinel, 'utf8'), '{"memory":"portable"}\n', 'machine discovery must not rewrite memory');

    const serialized = fs.readFileSync(first.snapshotPath, 'utf8');
    assert(!serialized.includes('uuid-machine-a'), 'raw system UUID must not be persisted');
    assert(!serialized.includes('bios-a'), 'raw BIOS serial must not be persisted');
    assert.equal(first.report.privacy.rawHardwareIdentifiersPersisted, false);

    assert(first.report.powershell.commands.some(row => row.name === 'Get-Service'));
    assert(first.report.pathApps.some(row => row.name === 'git.exe'));
    assert(first.report.shellAssociations.some(row => row.extension === '.html'));
    assert(first.report.installedApps.some(row => row.name === 'Microsoft Edge'));
    assert(first.report.cim.classes.some(row => row.name === 'WmiMonitorBrightnessMethods' && row.available));
    assert(first.report.hardware.deviceClasses.some(row => row.class === 'Bluetooth'));
    assert(first.report.browsers.some(row => row.id === 'edge'));
    assert.equal(first.report.permissions.elevated, false);
    assert(first.report.recommendations.existingDrivers.every(row => row.status === 'READY'));
    assert(first.report.recommendations.existingDrivers.some(row => row.driverId === 'browser_native'));
    assert(!first.report.recommendations.nativeDriverGaps.some(row => row.capabilityId === 'browser.play_first_result'),
      'discovery must not call a registry-owned browser capability missing');
    assert(first.report.recommendations.nativeDriverGaps.some(row => row.capabilityId === 'service.restart'));
    assert(first.report.recommendations.nativeDriverGaps.some(row => row.capabilityId === 'display.set_brightness'));

    const second = await discovery.discover({ runner: async () => fixture('machine-b'), dataRoot: tempRoot, now: '2026-08-20T12:01:00.000Z' });
    assert.notEqual(second.report.fingerprint, first.report.fingerprint, 'moving to another PC must create a different machine map');
    assert(fs.existsSync(first.snapshotPath), 'first machine map must remain available');
    assert(fs.existsSync(second.snapshotPath), 'second machine map must persist separately');
    assert.equal(discovery.current({ dataRoot: tempRoot }).report.fingerprint, second.report.fingerprint);
    assert.equal(fs.readFileSync(memorySentinel, 'utf8'), '{"memory":"portable"}\n', 'portable memory must remain unchanged across machines');

    console.log('machine-discovery: PASS');
  } finally {
    const resolved = path.resolve(tempRoot);
    if (!resolved.startsWith(path.resolve(os.tmpdir()) + path.sep)) throw new Error('refusing to remove non-temp test directory');
    fs.rmSync(resolved, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

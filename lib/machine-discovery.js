'use strict';

/**
 * Windows machine discovery (P0-007).
 *
 * Discovery is machine-scoped, while conversations and memory remain rooted
 * in their existing portable stores. Moving the project/USB to another PC
 * therefore creates a new `.purpclaw/machines/<fingerprint>/capabilities.json`
 * without rewriting any human or mission state.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const CAPABILITIES = require('./capability-registry');

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(__dirname, '..');

function dataRoot(override) {
  return path.resolve(override || process.env.PURPCLAW_DATA || path.join(ROOT, '.purpclaw'));
}

const DISCOVERY_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'

function Read-DefaultValue([string]$Path) {
  try { return (Get-Item -LiteralPath $Path -ErrorAction Stop).GetValue('') } catch { return $null }
}

$osInfo = Get-CimInstance Win32_OperatingSystem
$computer = Get-CimInstance Win32_ComputerSystem
$bios = Get-CimInstance Win32_BIOS
$board = Get-CimInstance Win32_BaseBoard
$product = Get-CimInstance Win32_ComputerSystemProduct
$machineGuid = try { (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Cryptography' -ErrorAction Stop).MachineGuid } catch { $null }

$usefulCommands = @(
  'powershell.exe','pwsh.exe','Get-CimInstance','Get-PnpDevice','Get-NetAdapter',
  'Get-Service','Get-ScheduledTask','Get-AppxPackage','Start-Process','explorer.exe',
  'node.exe','npm.cmd','git.exe','python.exe','py.exe','pm2.cmd','docker.exe',
  'ffmpeg.exe','chrome.exe','msedge.exe','firefox.exe','brave.exe'
)
$commands = foreach ($name in $usefulCommands) {
  $cmd = Get-Command $name -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cmd) {
    [pscustomobject]@{
      name = $name
      type = [string]$cmd.CommandType
      source = if ($cmd.Source) { [string]$cmd.Source } else { [string]$cmd.Path }
      version = if ($cmd.Version) { [string]$cmd.Version } else { $null }
    }
  }
}

$modules = Get-Module -ListAvailable |
  Sort-Object Name, Version -Descending |
  Group-Object Name |
  ForEach-Object {
    $m = $_.Group | Select-Object -First 1
    [pscustomobject]@{ name = $m.Name; version = [string]$m.Version }
  } | Sort-Object name

$associations = foreach ($extension in @('.html','.htm','.pdf','.txt','.png','.jpg','.mp3','.mp4')) {
  $class = Read-DefaultValue ("Registry::HKEY_CLASSES_ROOT\" + $extension)
  $openCommand = if ($class) { Read-DefaultValue ("Registry::HKEY_CLASSES_ROOT\" + $class + '\shell\open\command') } else { $null }
  [pscustomobject]@{ extension = $extension; class = $class; openCommand = $openCommand }
}

$uninstallRoots = @(
  'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
)
$installedApps = foreach ($root in $uninstallRoots) {
  Get-ItemProperty $root -ErrorAction SilentlyContinue |
    Where-Object { $_.DisplayName } |
    ForEach-Object {
      [pscustomobject]@{
        name = [string]$_.DisplayName
        version = if ($_.DisplayVersion) { [string]$_.DisplayVersion } else { $null }
        publisher = if ($_.Publisher) { [string]$_.Publisher } else { $null }
      }
    }
}
$installedApps = $installedApps | Sort-Object name, version -Unique

$cimClasses = foreach ($className in @(
  'Win32_OperatingSystem','Win32_ComputerSystem','Win32_Processor','Win32_VideoController',
  'Win32_SoundDevice','Win32_NetworkAdapter','Win32_PnPEntity','Win32_Service',
  'Win32_LogicalDisk','Win32_Battery','WmiMonitorBrightness','WmiMonitorBrightnessMethods'
)) {
  $namespace = if ($className -like 'WmiMonitor*') { 'root/wmi' } else { 'root/cimv2' }
  $available = $false
  try { $available = $null -ne (Get-CimClass -Namespace $namespace -ClassName $className -ErrorAction Stop) } catch {}
  [pscustomobject]@{ name = $className; namespace = $namespace; available = [bool]$available }
}

$processors = Get-CimInstance Win32_Processor | ForEach-Object {
  [pscustomobject]@{ name = $_.Name; cores = $_.NumberOfCores; logicalProcessors = $_.NumberOfLogicalProcessors; architecture = $_.Architecture }
}
$graphics = Get-CimInstance Win32_VideoController | ForEach-Object {
  [pscustomobject]@{ name = $_.Name; adapterRam = $_.AdapterRAM; driverVersion = $_.DriverVersion; status = $_.Status }
}
$audio = Get-CimInstance Win32_SoundDevice | ForEach-Object {
  [pscustomobject]@{ name = $_.Name; manufacturer = $_.Manufacturer; status = $_.Status }
}
$networks = Get-CimInstance Win32_NetworkAdapter -Filter 'PhysicalAdapter=True' | ForEach-Object {
  [pscustomobject]@{ name = $_.Name; adapterType = $_.AdapterType; enabled = $_.NetEnabled; status = $_.NetConnectionStatus }
}
$deviceClasses = Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
  Group-Object Class | ForEach-Object {
    [pscustomobject]@{ class = if ($_.Name) { $_.Name } else { 'Unknown' }; count = $_.Count }
  } | Sort-Object class

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
$isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$executionPolicies = Get-ExecutionPolicy -List | ForEach-Object {
  [pscustomobject]@{ scope = [string]$_.Scope; policy = [string]$_.ExecutionPolicy }
}

[pscustomobject]@{
  platform = 'win32'
  hostname = [Environment]::MachineName
  identity = [pscustomobject]@{
    machineGuid = $machineGuid
    systemUuid = $product.UUID
    biosSerial = $bios.SerialNumber
    boardSerial = $board.SerialNumber
  }
  windows = [pscustomobject]@{
    caption = $osInfo.Caption
    version = $osInfo.Version
    build = $osInfo.BuildNumber
    architecture = $osInfo.OSArchitecture
    manufacturer = $computer.Manufacturer
    model = $computer.Model
  }
  powershell = [pscustomobject]@{
    version = $PSVersionTable.PSVersion.ToString()
    edition = $PSVersionTable.PSEdition
    commands = @($commands)
    modules = @($modules)
  }
  shellAssociations = @($associations)
  installedApps = @($installedApps)
  cim = [pscustomobject]@{ classes = @($cimClasses) }
  hardware = [pscustomobject]@{
    processors = @($processors)
    graphics = @($graphics)
    audio = @($audio)
    networks = @($networks)
    deviceClasses = @($deviceClasses)
    memoryBytes = [uint64]$computer.TotalPhysicalMemory
  }
  permissions = [pscustomobject]@{
    elevated = [bool]$isAdmin
    executionPolicies = @($executionPolicies)
  }
} | ConvertTo-Json -Depth 9 -Compress
`;

async function runPowerShell() {
  if (process.platform !== 'win32') {
    return {
      platform: process.platform,
      hostname: os.hostname(),
      identity: { hostname: os.hostname(), platform: process.platform, arch: process.arch },
      windows: null,
      powershell: { version: null, edition: null, commands: [], modules: [] },
      shellAssociations: [], installedApps: [], cim: { classes: [] },
      hardware: { processors: [], graphics: [], audio: [], networks: [], deviceClasses: [], memoryBytes: os.totalmem() },
      permissions: { elevated: null, executionPolicies: [] },
    };
  }
  const { stdout, stderr } = await execFileAsync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', DISCOVERY_SCRIPT,
  ], { windowsHide: true, timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
  const text = String(stdout || '').trim();
  if (!text) throw new Error(`machine discovery returned no data${stderr ? `: ${String(stderr).trim()}` : ''}`);
  return JSON.parse(text.slice(text.indexOf('{')));
}

function asArray(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function uniqueSorted(rows, key) {
  const seen = new Set();
  return asArray(rows).filter(Boolean).filter(row => {
    const value = String(row && row[key] || '').trim().toLowerCase();
    if (!value || seen.has(value)) return false;
    seen.add(value);
    return true;
  }).sort((a, b) => String(a[key] || '').localeCompare(String(b[key] || '')));
}

function fingerprint(raw) {
  const identity = raw && raw.identity || {};
  const stable = [
    raw && raw.platform,
    identity.machineGuid,
    identity.systemUuid,
    identity.biosSerial,
    identity.boardSerial,
    raw && raw.windows && raw.windows.manufacturer,
    raw && raw.windows && raw.windows.model,
  ].map(value => String(value || '').trim().toLowerCase()).filter(Boolean).join('|');
  if (!stable) throw new Error('machine discovery could not establish a stable identity');
  return `machine-${crypto.createHash('sha256').update(stable).digest('hex').slice(0, 24)}`;
}

function browserFacts(raw, commands, installedApps) {
  const aliases = [
    ['edge', /\b(edge|msedge)\b/i, /msedge/i],
    ['chrome', /\b(chrome|google chrome)\b/i, /chrome/i],
    ['firefox', /\bfirefox\b/i, /firefox/i],
    ['brave', /\bbrave\b/i, /brave/i],
  ];
  return aliases.map(([id, appPattern, commandPattern]) => {
    const command = commands.find(row => commandPattern.test(row.name || ''));
    const app = installedApps.find(row => appPattern.test(row.name || ''));
    return { id, available: !!(command || app), command: command && command.source || null, version: command && command.version || app && app.version || null };
  }).filter(row => row.available);
}

function driverRecommendations(report) {
  const commandNames = new Set(report.powershell.commands.map(row => String(row.name || '').toLowerCase()));
  const has = (...names) => names.some(name => commandNames.has(name.toLowerCase()));
  const windowsReady = report.platform === 'win32' && has('powershell.exe');
  const probes = {
    filesystem_native: [true, 'Node filesystem APIs available'],
    windows_pc_native: [windowsReady, windowsReady ? 'Windows + PowerShell found' : 'Windows + PowerShell required'],
    git_native: [has('git.exe'), has('git.exe') ? 'git.exe found' : 'git.exe missing'],
    node_native: [has('node.exe'), has('node.exe') ? 'node.exe found' : 'node.exe missing'],
    python_native: [has('python.exe', 'py.exe'), has('python.exe', 'py.exe') ? 'Python launcher found' : 'Python launcher missing'],
    browser_native: [report.browsers.length > 0, report.browsers.length
      ? `${report.browsers.map(browser => browser.id).join(', ')} browser found`
      : 'No supported browser found'],
  };
  // Driver ownership comes from the semantic registry. Discovery contributes
  // only this machine's health overlay; it must never carry a second hardcoded
  // list of what PurpClaw implements.
  const existing = CAPABILITIES.drivers().map(driverId => {
    const [ready, evidence] = probes[driverId] || [false, 'No machine-discovery probe registered'];
    return { driverId, status: ready ? 'READY' : 'UNAVAILABLE', evidence: [evidence] };
  });
  const brightnessClass = report.cim.classes.find(row => row.name === 'WmiMonitorBrightnessMethods');
  const gapEvidence = {
    'service.restart': windowsReady && has('get-service')
      ? ['Windows Service APIs present; canonical registry has no lifecycle driver']
      : ['Canonical registry has no lifecycle driver'],
    'display.set_brightness': brightnessClass && brightnessClass.available
      ? ['WMI brightness API present; canonical registry has no implementation owner']
      : ['Canonical registry has no implementation owner'],
  };
  const missing = CAPABILITIES.backendGaps().map(capability => ({
    capabilityId: capability.capability_id,
    classification: 'MISSING_BACKEND',
    evidence: gapEvidence[capability.capability_id] || ['Canonical capability has no eligible driver'],
  }));
  return { existingDrivers: existing, nativeDriverGaps: missing };
}

function normalize(raw, now = new Date().toISOString()) {
  const commands = uniqueSorted(raw && raw.powershell && raw.powershell.commands, 'name');
  const installedApps = uniqueSorted(raw && raw.installedApps, 'name');
  const report = {
    schemaVersion: 1,
    fingerprint: fingerprint(raw),
    discoveredAt: now,
    platform: raw.platform || process.platform,
    machine: {
      hostname: raw.hostname || null,
      windows: raw.windows || null,
    },
    powershell: {
      version: raw.powershell && raw.powershell.version || null,
      edition: raw.powershell && raw.powershell.edition || null,
      commands,
      modules: uniqueSorted(raw.powershell && raw.powershell.modules, 'name'),
    },
    pathApps: commands.filter(row => /\.(exe|cmd)$/i.test(row.name || '') || ['node.exe', 'python.exe', 'py.exe'].includes(String(row.name || '').toLowerCase())),
    shellAssociations: uniqueSorted(raw.shellAssociations, 'extension'),
    installedApps,
    cim: { classes: uniqueSorted(raw.cim && raw.cim.classes, 'name') },
    hardware: {
      processors: asArray(raw.hardware && raw.hardware.processors),
      graphics: asArray(raw.hardware && raw.hardware.graphics),
      audio: asArray(raw.hardware && raw.hardware.audio),
      networks: asArray(raw.hardware && raw.hardware.networks),
      deviceClasses: uniqueSorted(raw.hardware && raw.hardware.deviceClasses, 'class'),
      memoryBytes: Number(raw.hardware && raw.hardware.memoryBytes || 0),
    },
    permissions: {
      elevated: raw.permissions && typeof raw.permissions.elevated === 'boolean' ? raw.permissions.elevated : null,
      executionPolicies: asArray(raw.permissions && raw.permissions.executionPolicies),
    },
    browsers: browserFacts(raw, commands, installedApps),
    privacy: { rawHardwareIdentifiersPersisted: false, fingerprintAlgorithm: 'sha256-truncated-24' },
  };
  report.recommendations = driverRecommendations(report);
  return report;
}

function persist(report, overrideDataRoot) {
  const root = path.join(dataRoot(overrideDataRoot), 'machines');
  const machineDir = path.join(root, report.fingerprint);
  fs.mkdirSync(machineDir, { recursive: true });
  const snapshotPath = path.join(machineDir, 'capabilities.json');
  fs.writeFileSync(snapshotPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(root, 'current.json'), `${JSON.stringify({
    fingerprint: report.fingerprint,
    discoveredAt: report.discoveredAt,
    snapshot: path.relative(root, snapshotPath).replace(/\\/g, '/'),
  }, null, 2)}\n`, 'utf8');
  return snapshotPath;
}

async function discover(options = {}) {
  const runner = options.runner || runPowerShell;
  const raw = await runner();
  const report = normalize(raw, options.now || new Date().toISOString());
  const snapshotPath = options.persist === false ? null : persist(report, options.dataRoot);
  if (typeof options.onEvent === 'function') {
    options.onEvent('machine.discovery.completed', {
      fingerprint: report.fingerprint,
      discoveredAt: report.discoveredAt,
      snapshotPath,
    });
  }
  return { ok: true, report, snapshotPath };
}

function current(options = {}) {
  const root = path.join(dataRoot(options.dataRoot), 'machines');
  const pointerPath = path.join(root, 'current.json');
  if (!fs.existsSync(pointerPath)) return { ok: false, reason: 'not-discovered', report: null };
  const pointer = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
  const snapshotPath = path.resolve(root, pointer.snapshot || '');
  if (path.dirname(snapshotPath) !== path.join(root, pointer.fingerprint)) {
    throw new Error('machine discovery pointer escaped its fingerprint directory');
  }
  const report = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  return { ok: true, report, snapshotPath };
}

module.exports = {
  discover,
  current,
  normalize,
  fingerprint,
  driverRecommendations,
  runPowerShell,
  persist,
  _script: DISCOVERY_SCRIPT,
};

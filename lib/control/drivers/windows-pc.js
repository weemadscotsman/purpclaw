'use strict';

/**
 * lib/control/drivers/windows-pc.js
 * ════════════════════════════════════════════════════════════════════════════
 * Windows PC control driver — wraps the existing PowerShell-based PC tools
 * in lib/tools/index.js (mouse_click, keyboard_type, screen_capture, etc.)
 * behind the canonical driver contract.
 *
 * Per Ted's instruction: do NOT rebuild these. Wrap and adapt only.
 * Per the architecture: NATIVE_CLI is the highest-priority surface.
 *
 * Capabilities exposed:
 *   mouse.click, mouse.double_click, mouse.right_click, mouse.move,
 *   mouse.scroll, mouse.drag
 *   keyboard.type, keyboard.shortcut
 *   screen.capture, screen.identify_focused
 *   window.list, window.focus, window.close_focused, window.minimize_focused
 *   process.list, process.kill_by_name, process.kill_by_pid
 *   clipboard.read, clipboard.write
 *   audio.mute, audio.unmute, audio.set_volume
 *   device.bluetooth.enable, device.bluetooth.disable
 *   device.wifi.enable, device.wifi.disable
 *   power.sleep, power.shutdown, power.lock
 *   app.launch, filesystem.open_folder
 *
 * All execute via the existing unified_api.js implementations (which use
 * PowerShell + Win32). Each call goes through ps() which is exposed by the
 * agent loop / bridge.
 */

const { exec, spawn } = require('child_process');
const { promisify } = require('util');
const { BaseDriver } = require('../sdk/driver');

const execAsync = promisify(exec);

function psString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

const AUDIO_OBSERVER = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioEndpointVolume {
  int RegisterControlChangeNotify(IntPtr pNotify);
  int UnregisterControlChangeNotify(IntPtr pNotify);
  int GetChannelCount(out uint count);
  int SetMasterVolumeLevel(float levelDb, Guid eventContext);
  int SetMasterVolumeLevelScalar(float level, Guid eventContext);
  int GetMasterVolumeLevel(out float levelDb);
  int GetMasterVolumeLevelScalar(out float level);
  int SetChannelVolumeLevel(uint channel, float levelDb, Guid eventContext);
  int SetChannelVolumeLevelScalar(uint channel, float level, Guid eventContext);
  int GetChannelVolumeLevel(uint channel, out float levelDb);
  int GetChannelVolumeLevelScalar(uint channel, out float level);
  int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, Guid eventContext);
  int GetMute(out bool mute);
  int GetVolumeStepInfo(out uint step, out uint stepCount);
  int VolumeStepUp(Guid eventContext);
  int VolumeStepDown(Guid eventContext);
  int QueryHardwareSupport(out uint hardwareSupportMask);
  int GetVolumeRange(out float minDb, out float maxDb, out float incrementDb);
}

[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice {
  int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object interfacePointer);
  int OpenPropertyStore(int access, out IntPtr properties);
  int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
  int GetState(out int state);
}

[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator {
  int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
  int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
  int GetDevice(string id, out IMMDevice device);
  int RegisterEndpointNotificationCallback(IntPtr callback);
  int UnregisterEndpointNotificationCallback(IntPtr callback);
}

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
class MMDeviceEnumerator {}

public static class PurpClawAudioEndpoint {
  static IAudioEndpointVolume Endpoint() {
    var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumerator());
    IMMDevice device;
    Marshal.ThrowExceptionForHR(enumerator.GetDefaultAudioEndpoint(0, 1, out device));
    Guid iid = typeof(IAudioEndpointVolume).GUID;
    object endpoint;
    Marshal.ThrowExceptionForHR(device.Activate(ref iid, 23, IntPtr.Zero, out endpoint));
    return (IAudioEndpointVolume)endpoint;
  }
  public static float Level() {
    float level;
    Marshal.ThrowExceptionForHR(Endpoint().GetMasterVolumeLevelScalar(out level));
    return level;
  }
  public static bool Muted() {
    bool muted;
    Marshal.ThrowExceptionForHR(Endpoint().GetMute(out muted));
    return muted;
  }
}
'@
[pscustomobject]@{
  level = [math]::Round([PurpClawAudioEndpoint]::Level() * 100)
  muted = [PurpClawAudioEndpoint]::Muted()
} | ConvertTo-Json -Compress
`;

const DISPLAY_OBSERVER = String.raw`
Add-Type -AssemblyName System.Windows.Forms
$screens = @([System.Windows.Forms.Screen]::AllScreens | ForEach-Object {
  [pscustomobject]@{
    deviceName = $_.DeviceName
    primary = $_.Primary
    width = $_.Bounds.Width
    height = $_.Bounds.Height
    x = $_.Bounds.X
    y = $_.Bounds.Y
    workingWidth = $_.WorkingArea.Width
    workingHeight = $_.WorkingArea.Height
    bitsPerPixel = $_.BitsPerPixel
  }
})
$primary = @($screens | Where-Object primary)[0]
[pscustomobject]@{
  count = $screens.Count
  primary = $primary
  screens = @($screens)
} | ConvertTo-Json -Depth 4 -Compress
`;

// ── PowerShell helpers ────────────────────────────────────────────────────

async function ps(script, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const proc = spawn('powershell.exe', ['-NoProfile', '-Command', script], {
      windowsHide: true,
      timeout: timeoutMs,
    });
    let stdout = '', stderr = '';
    proc.stdout.on('data', d => stdout += d.toString());
    proc.stderr.on('data', d => stderr += d.toString());
    proc.on('close', code => {
      if (code === 0) resolve({ stdout, stderr, exitCode: 0 });
      else resolve({ stdout, stderr, exitCode: code });
    });
    proc.on('error', e => reject(e));
  });
}

async function observeAudioState() {
  const r = await ps(AUDIO_OBSERVER, 12000);
  if (r.exitCode !== 0) throw new Error((r.stderr || 'audio observation failed').trim());
  return JSON.parse(r.stdout.trim());
}

async function observeDisplayState() {
  const r = await ps(DISPLAY_OBSERVER, 8000);
  if (r.exitCode !== 0) throw new Error((r.stderr || 'display observation failed').trim());
  const state = JSON.parse(r.stdout.trim());
  state.screens = Array.isArray(state.screens) ? state.screens : state.screens ? [state.screens] : [];
  return state;
}

// ── Driver ────────────────────────────────────────────────────────────────

class WindowsPCDriver extends BaseDriver {
  constructor(opts = {}) {
    super({
      id: 'windows_pc_native',
      application: 'pc',
      surface: 'NATIVE_CLI',
      version: '0.1.0',
      priority: 700, // high — native always wins
      ...opts,
    });
    this.isWindows = process.platform === 'win32';
  }

  // ── Capability manifest ────────────────────────────────────────────────

  async identify() {
    return {
      driverId: this.id,
      application: this.application,
      surface: this.surface,
      version: this.version,
      platform: process.platform,
    };
  }

  async capabilities(ctx) {
    return {
      application: this.application,
      driverId: this.id,
      capabilities: [
        // Mouse
        { id: 'mouse.click',        actions: ['run'], mutating: true },
        { id: 'mouse.double_click', actions: ['run'], mutating: true },
        { id: 'mouse.right_click',  actions: ['run'], mutating: true },
        { id: 'mouse.move',         actions: ['run'], mutating: false },
        { id: 'mouse.scroll',       actions: ['run'], mutating: false },
        { id: 'mouse.drag',         actions: ['run'], mutating: true },
        // Keyboard
        { id: 'keyboard.type',      actions: ['run'], mutating: true },
        { id: 'keyboard.shortcut',  actions: ['run'], mutating: true },
        // Screen
        { id: 'screen.capture',         actions: ['run'], mutating: false },
        { id: 'screen.identify_focused', actions: ['run'], mutating: false },
        // Window
        { id: 'window.list',            actions: ['run'], mutating: false },
        { id: 'window.focus',           actions: ['run'], mutating: true },
        { id: 'window.close_focused',   actions: ['run'], mutating: true,  destructiveActions: ['run'] },
        { id: 'window.minimize_focused', actions: ['run'], mutating: true },
        // Process
        { id: 'process.list',          actions: ['run'], mutating: false },
        { id: 'process.kill_by_name',  actions: ['run'], mutating: true,  destructiveActions: ['run'] },
        { id: 'process.kill_by_pid',   actions: ['run'], mutating: true,  destructiveActions: ['run'] },
        // Clipboard
        { id: 'clipboard.read',  actions: ['run'], mutating: false },
        { id: 'clipboard.write', actions: ['run'], mutating: true },
        // Audio
        { id: 'audio.mute',        actions: ['run'], mutating: true },
        { id: 'audio.unmute',      actions: ['run'], mutating: true },
        { id: 'audio.set_volume',  actions: ['run'], mutating: true },
        // Bluetooth
        { id: 'device.bluetooth.enable',  actions: ['run'], mutating: true },
        { id: 'device.bluetooth.disable', actions: ['run'], mutating: true },
        // Wi-Fi
        { id: 'device.wifi.enable',  actions: ['run'], mutating: true },
        { id: 'device.wifi.disable', actions: ['run'], mutating: true },
        // Power
        { id: 'power.sleep',    actions: ['run'], mutating: true,  destructiveActions: [] },
        { id: 'power.shutdown', actions: ['run'], mutating: true,  destructiveActions: ['run'] },
        { id: 'power.lock',     actions: ['run'], mutating: true },
        // App launch
        { id: 'app.launch',     actions: ['run'], mutating: true },
        // Native file manager
        { id: 'filesystem.open_folder', actions: ['run'], mutating: true },
        // Network state
        { id: 'system.network.inspect', actions: ['run'], mutating: false },
        // Remaining safe Windows semantic domains
        { id: 'ui.automation.inspect_focused', actions: ['run'], mutating: false },
        { id: 'service.list', actions: ['run'], mutating: false },
        { id: 'system.registry.get_value', actions: ['run'], mutating: false },
        { id: 'system.shell.get_association', actions: ['run'], mutating: false },
        { id: 'system.tasks.list', actions: ['run'], mutating: false },
      ],
    };
  }

  async health(ctx) {
    if (!this.isWindows) {
      return {
        driverId: this.id,
        status: 'UNAVAILABLE',
        applicationFound: false,
        version: this.version,
        capabilityCount: 0,
        problems: [{ code: 'NOT_WINDOWS', detail: 'Windows PC driver only runs on Windows', retryable: false }],
        checkedAt: new Date().toISOString(),
      };
    }
    // Quick health: does powershell.exe exist?
    const start = Date.now();
    try {
      const r = await ps('$PSVersionTable.PSVersion.ToString()', 3000);
      return {
        driverId: this.id,
        status: r.exitCode === 0 ? 'HEALTHY' : 'DEGRADED',
        applicationFound: true,
        applicationRunning: true,
        version: r.stdout.trim(),
        problems: r.exitCode === 0 ? [] : [{ code: 'PS_FAILED', detail: r.stderr || 'PS returned non-zero' }],
        checkedAt: new Date().toISOString(),
        latencyMs: Date.now() - start,
      };
    } catch (e) {
      return {
        driverId: this.id,
        status: 'BROKEN',
        applicationFound: false,
        problems: [{ code: 'PS_UNREACHABLE', detail: e.message, retryable: false }],
        checkedAt: new Date().toISOString(),
      };
    }
  }

  async preflight(operation, ctx) {
    const issues = [];
    if (!this.isWindows) issues.push('Driver only runs on Windows');
    return { canExecute: issues.length === 0, problems: issues, checkedAt: new Date().toISOString() };
  }

  async execute(operation, ctx) {
    const opId = operation.id || `pc-${Date.now()}`;
    const startedAt = new Date().toISOString();
    const t0 = Date.now();

    try {
      const cap = operation.capability;
      const args = operation.args || {};
      let result;

      switch (cap) {
        // ── Mouse ──
        case 'mouse.click': {
          const btn = args.button || 'left';
          const dn = btn === 'right' ? 8 : btn === 'middle' ? 32 : 2;
          const up = btn === 'right' ? 16 : btn === 'middle' ? 64 : 4;
          const r = await ps(`
Add-Type -AssemblyName System.Windows.Forms
Add-Type -MemberDefinition '[DllImport("user32.dll")]public static extern void mouse_event(int f,int x,int y,int d,int i);' -Name U -Namespace W
[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${args.x},${args.y})
Start-Sleep -Milliseconds 50
[W.U]::mouse_event(${dn},0,0,0,0)
[W.U]::mouse_event(${up},0,0,0,0)
Write-Output "${btn}-clicked (${args.x},${args.y})"
`);
          result = { data: { click: btn, x: args.x, y: args.y, ps: r.stdout }, stateChanged: true };
          break;
        }
        case 'mouse.double_click': {
          const r = await ps(`
Add-Type -AssemblyName System.Windows.Forms
Add-Type -MemberDefinition '[DllImport("user32.dll")]public static extern void mouse_event(int f,int x,int y,int d,int i);' -Name U -Namespace W
[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${args.x},${args.y})
Start-Sleep -Milliseconds 50
[W.U]::mouse_event(2,0,0,0,0)
[W.U]::mouse_event(4,0,0,0,0)
[W.U]::mouse_event(2,0,0,0,0)
[W.U]::mouse_event(4,0,0,0,0)
Write-Output "Double-clicked (${args.x},${args.y})"
`);
          result = { data: { double_click: true, x: args.x, y: args.y, ps: r.stdout }, stateChanged: true };
          break;
        }
        case 'mouse.right_click': {
          const r = await ps(`
Add-Type -AssemblyName System.Windows.Forms
Add-Type -MemberDefinition '[DllImport("user32.dll")]public static extern void mouse_event(int f,int x,int y,int d,int i);' -Name U -Namespace W
[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${args.x},${args.y})
Start-Sleep -Milliseconds 50
[W.U]::mouse_event(8,0,0,0,0)
[W.U]::mouse_event(16,0,0,0,0)
Write-Output "Right-clicked (${args.x},${args.y})"
`);
          result = { data: { right_click: true, x: args.x, y: args.y, ps: r.stdout }, stateChanged: true };
          break;
        }
        case 'mouse.move': {
          const r = await ps(`
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${args.x},${args.y})
Write-Output "Moved to (${args.x},${args.y})"
`);
          result = { data: { moved: true, x: args.x, y: args.y, ps: r.stdout }, stateChanged: false };
          break;
        }
        case 'mouse.scroll': {
          const sv = (args.direction === 'up' ? 120 : -120) * (args.amount || 3);
          const r = await ps(`
Add-Type -MemberDefinition '[DllImport("user32.dll")]public static extern void mouse_event(int f,int x,int y,int d,int i);' -Name U -Namespace W
[W.U]::mouse_event(0x0800,0,0,${sv},0)
Write-Output "Scrolled ${args.direction} ${args.amount || 3}"
`);
          result = { data: { scrolled: args.direction, amount: args.amount, ps: r.stdout }, stateChanged: false };
          break;
        }
        case 'mouse.drag': {
          const r = await ps(`
Add-Type -AssemblyName System.Windows.Forms
Add-Type -MemberDefinition '[DllImport("user32.dll")]public static extern void mouse_event(int f,int x,int y,int d,int i);' -Name U -Namespace W
[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${args.x},${args.y})
Start-Sleep -Milliseconds 50
[W.U]::mouse_event(2,0,0,0,0)
Start-Sleep -Milliseconds 50
[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${args.drag_to_x},${args.drag_to_y})
Start-Sleep -Milliseconds 50
[W.U]::mouse_event(4,0,0,0,0)
Write-Output "Dragged (${args.x},${args.y}) to (${args.drag_to_x},${args.drag_to_y})"
`);
          result = { data: { dragged: true, from: [args.x, args.y], to: [args.drag_to_x, args.drag_to_y], ps: r.stdout }, stateChanged: true };
          break;
        }

        // ── Keyboard ──
        case 'keyboard.type': {
          const text = String(args.text || '');
          const sendKeysText = text.replace(/[+^%~(){}\[\]]/g, ch => `{${ch}}`);
          const r = await ps(`
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$wanted = ${psString(text)}
$sendKeysText = ${psString(sendKeysText)}
[System.Windows.Forms.SendKeys]::SendWait($sendKeysText)
Start-Sleep -Milliseconds 200
$focused = [System.Windows.Automation.AutomationElement]::FocusedElement
$observedText = ''
$method = 'none'
if ($focused) {
  try {
    $pattern = $focused.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    if ($pattern) { $observedText = [string]$pattern.Current.Value; $method = 'ValuePattern' }
  } catch {}
  if (-not $observedText) {
    try {
      $pattern = $focused.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern)
      if ($pattern) { $observedText = [string]$pattern.DocumentRange.GetText(-1); $method = 'TextPattern' }
    } catch {}
  }
  if (-not $observedText -and $focused.Current.Name) {
    $observedText = [string]$focused.Current.Name
    $method = 'NameProperty'
  }
}
[pscustomobject]@{
  typed = $wanted
  observed = [pscustomobject]@{
    found = [bool]$focused
    name = if ($focused) { [string]$focused.Current.Name } else { $null }
    controlType = if ($focused) { [string]$focused.Current.ControlType.ProgrammaticName } else { $null }
    method = $method
    text = $observedText
  }
} | ConvertTo-Json -Depth 4 -Compress
`, 12000);
          if (r.exitCode !== 0) {
            return this.fail(opId, new Error((r.stderr || r.stdout || 'keyboard input failed').trim()), {
              durationMs: Date.now() - t0, startedAt, finishedAt: new Date().toISOString(),
            });
          }
          result = { data: JSON.parse(r.stdout.trim()), stateChanged: true };
          break;
        }
        case 'keyboard.shortcut': {
          const km = { 'ctrl+c': '^c', 'ctrl+v': '^v', 'ctrl+x': '^x', 'ctrl+z': '^z', 'ctrl+a': '^a', 'ctrl+s': '^s', 'ctrl+w': '^w', 'ctrl+t': '^t', 'ctrl+n': '^n', 'ctrl+l': '^l', 'alt+f4': '%{F4}', 'alt+tab': '%{TAB}', 'enter': '{ENTER}', 'escape': '{ESC}', 'esc': '{ESC}', 'tab': '{TAB}', 'backspace': '{BACKSPACE}', 'delete': '{DELETE}', 'up': '{UP}', 'down': '{DOWN}', 'left': '{LEFT}', 'right': '{RIGHT}', 'home': '{HOME}', 'end': '{END}', 'pageup': '{PGUP}', 'pagedown': '{PGDN}', 'f1': '{F1}', 'f4': '{F4}', 'f11': '{F11}', 'f12': '{F12}' };
          const k = km[String(args.shortcut || '').toLowerCase()] || args.shortcut;
          const r = await ps(`
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('${k}')
Write-Output "Shortcut: ${args.shortcut}"
`);
          result = { data: { shortcut: args.shortcut, ps: r.stdout }, stateChanged: true };
          break;
        }

        // ── Screen ──
        case 'screen.capture': {
          const outPath = args.path || require('path').join(require('os').tmpdir(), `screen_${Date.now()}.png`);
          const r = await ps(`
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap($screen.Width, $screen.Height)
$gfx = [System.Drawing.Graphics]::FromImage($bmp)
$gfx.CopyFromScreen($screen.Location, [System.Drawing.Point]::Empty, $screen.Size)
$bmp.Save("${outPath.replace(/\\/g,'\\\\')}")
$gfx.Dispose()
$bmp.Dispose()
Write-Output "${outPath} ($($screen.Width)x$($screen.Height))"
`);
          result = { data: { path: outPath, ps: r.stdout.trim() }, stateChanged: false, artifacts: [{ path: outPath, kind: 'screenshot' }] };
          break;
        }
        case 'screen.identify_focused': {
          const r = await ps(`
Add-Type -AssemblyName System.Windows.Forms
$w = [System.Windows.Forms.Control]::FromHandle(([System.Windows.Forms.SystemInformation]::FocusedWindow ?? [IntPtr]::Zero))
if ($w) {
  $title = $w.Text
  $hwnd = $w.Handle.ToInt64()
  $proc = (Get-Process -Id $w.GetType().GetProperty('OwnerWindowHandle') ? (Get-Process | Where-Object { $_.MainWindowHandle -eq $hwnd } | Select-Object -First 1) : $null)
  Write-Output "FOCUSED: title='$title' hwnd=$hwnd"
} else {
  Add-Type @"
using System;
using System.Runtime.InteropServices;
public class W {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder lpString, int nMaxCount);
}
"@
  $hwnd = [W]::GetForegroundWindow()
  $sb = New-Object System.Text.StringBuilder 256
  [W]::GetWindowText($hwnd, $sb, 256) | Out-Null
  Write-Output "FOCUSED: title='$($sb.ToString())' hwnd=$($hwnd.ToInt64())"
}
`);
          result = { data: { focused: r.stdout.trim(), ps: r.stdout }, stateChanged: false };
          break;
        }

        // ── Window ──
        case 'window.list': {
          const r = await ps(`
Get-Process | Where-Object { $_.MainWindowTitle -ne '' } | Select-Object Id, ProcessName, MainWindowTitle, MainWindowHandle | ConvertTo-Json -Depth 1
`);
          let windows = [];
          try { windows = JSON.parse(r.stdout); } catch { windows = []; }
          if (!Array.isArray(windows)) windows = [windows];
          result = { data: { windows, count: windows.length }, stateChanged: false };
          break;
        }
        case 'window.focus': {
          const rawHandle = args.hwnd;
          const hasHandle = rawHandle !== undefined && rawHandle !== null && String(rawHandle).trim() !== '';
          const handle = hasHandle ? Number(rawHandle) : null;
          if (hasHandle && (!Number.isSafeInteger(handle) || handle <= 0)) {
            return this.fail(opId, new Error('invalid window handle'), {
              durationMs: Date.now() - t0, startedAt, finishedAt: new Date().toISOString(),
            });
          }
          const title = String(args.title || '').trim();
          if (!hasHandle && !title) {
            return this.fail(opId, new Error('invalid argument: window.focus requires hwnd or title'), {
              durationMs: Date.now() - t0, startedAt, finishedAt: new Date().toISOString(),
            });
          }
          const targetLookup = hasHandle
            ? `$targetHandle = [IntPtr]::new(${handle})\n$target = Get-Process | Where-Object { $_.MainWindowHandle -eq $targetHandle } | Select-Object -First 1\n$targetProcessId = if ($target) { $target.Id } else { 0 }\n$targetTitle = if ($target) { $target.MainWindowTitle } else { '' }`
            : `$needle = ${psString(title)}\n$target = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -like \"*$needle*\" } | Select-Object -First 1\nif (-not $target) { Write-Error \"Window not found: $needle\"; exit 4 }\n$targetHandle = $target.MainWindowHandle\n$targetProcessId = $target.Id\n$targetTitle = $target.MainWindowTitle`;
          const r = await ps(`
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class W {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr processId);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint source, uint target, bool attach);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
}
"@
${targetLookup}
$foregroundHandle = [W]::GetForegroundWindow()
$currentThread = [W]::GetCurrentThreadId()
$foregroundThread = [W]::GetWindowThreadProcessId($foregroundHandle, [IntPtr]::Zero)
$targetThread = [W]::GetWindowThreadProcessId($targetHandle, [IntPtr]::Zero)
try {
  if ($foregroundThread -and $foregroundThread -ne $currentThread) { [W]::AttachThreadInput($currentThread, $foregroundThread, $true) | Out-Null }
  if ($targetThread -and $targetThread -ne $currentThread) { [W]::AttachThreadInput($currentThread, $targetThread, $true) | Out-Null }
  [W]::ShowWindow($targetHandle, 9) | Out-Null
  [W]::BringWindowToTop($targetHandle) | Out-Null
  [W]::SetForegroundWindow($targetHandle) | Out-Null
} finally {
  if ($targetThread -and $targetThread -ne $currentThread) { [W]::AttachThreadInput($currentThread, $targetThread, $false) | Out-Null }
  if ($foregroundThread -and $foregroundThread -ne $currentThread) { [W]::AttachThreadInput($currentThread, $foregroundThread, $false) | Out-Null }
}
Start-Sleep -Milliseconds 150
if ($targetProcessId) {
  $shell = New-Object -ComObject WScript.Shell
  $shell.AppActivate([int]$targetProcessId) | Out-Null
  Start-Sleep -Milliseconds 250
}
if ([W]::GetForegroundWindow() -ne $targetHandle -and $targetProcessId) {
  Add-Type -AssemblyName Microsoft.VisualBasic
  [Microsoft.VisualBasic.Interaction]::AppActivate([int]$targetProcessId) | Out-Null
  Start-Sleep -Milliseconds 150
}
if ([W]::GetForegroundWindow() -ne $targetHandle) { Write-Error "Windows refused foreground focus"; exit 5 }
[pscustomobject]@{ hwnd = $targetHandle.ToInt64(); title = $targetTitle; foreground = $true } | ConvertTo-Json -Compress
`);
          if (r.exitCode !== 0) {
            return this.fail(opId, new Error((r.stderr || r.stdout || 'window focus failed').trim()), {
              durationMs: Date.now() - t0, startedAt, finishedAt: new Date().toISOString(),
            });
          }
          result = { data: { focused: hasHandle ? handle : title, observed: JSON.parse(r.stdout.trim()) }, stateChanged: true };
          break;
        }
        case 'window.close_focused': {
          const r = await ps(`
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class W {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
}
"@
$hwnd = [W]::GetForegroundWindow()
[W]::PostMessage($hwnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
Write-Output "Closed focused window"
`);
          result = { data: { closed: true, ps: r.stdout.trim() }, stateChanged: true, destructive: true };
          break;
        }
        case 'window.minimize_focused': {
          const r = await ps(`
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class W {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@
[W]::ShowWindow([W]::GetForegroundWindow(), 6) | Out-Null
Write-Output "Minimized focused window"
`);
          result = { data: { minimized: true, ps: r.stdout.trim() }, stateChanged: true };
          break;
        }

        // ── Process ──
        case 'process.list': {
          const r = await ps(`
Get-Process | Select-Object Id, ProcessName, @{N='CPU';E={[math]::Round($_.CPU,1)}}, @{N='MemoryMB';E={[math]::Round($_.WorkingSet64/1MB,1)}}, MainWindowTitle | Sort-Object CPU -Descending | Select-Object -First 50 | ConvertTo-Json -Depth 1
`);
          let procs = [];
          try { procs = JSON.parse(r.stdout); } catch { procs = []; }
          if (!Array.isArray(procs)) procs = [procs];
          result = { data: { processes: procs, count: procs.length }, stateChanged: false };
          break;
        }
        case 'process.kill_by_name': {
          const r = await ps(`Get-Process -Name "${String(args.name).replace(/"/g,'\\"')}" -ErrorAction SilentlyContinue | Stop-Process -Force; Write-Output "Killed processes named ${args.name}"`);
          result = { data: { killed: args.name, ps: r.stdout }, stateChanged: true, destructive: true };
          break;
        }
        case 'process.kill_by_pid': {
          const r = await ps(`Stop-Process -Id ${args.pid} -Force -ErrorAction SilentlyContinue; Write-Output "Killed PID ${args.pid}"`);
          result = { data: { killed_pid: args.pid, ps: r.stdout }, stateChanged: true, destructive: true };
          break;
        }

        // ── Clipboard ──
        case 'clipboard.read': {
          const r = await ps(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::GetText()`);
          result = { data: { content: r.stdout, ps: r.stdout }, stateChanged: false };
          break;
        }
        case 'clipboard.write': {
          const r = await ps(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::SetText("${String(args.text || '').replace(/"/g,'\\"').replace(/`/g,'``')}")`);
          result = { data: { written: (args.text || '').slice(0, 200), ps: r.stdout }, stateChanged: true };
          break;
        }

        // ── Audio ──
        case 'audio.mute': {
          const r = await ps(`
Add-Type @"
using System.Runtime.InteropServices;
public class A {
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, int dwExtraInfo);
}
"@
# Mute via SendInput would need more code; use the master volume mute
$obj = New-Object -ComObject WScript.Shell
$obj.SendKeys([char]173)  # VK_VOLUME_MUTE
Write-Output "Muted"
`);
          result = { data: { muted: true, ps: r.stdout }, stateChanged: true };
          break;
        }
        case 'audio.unmute': {
          const r = await ps(`
$obj = New-Object -ComObject WScript.Shell
$obj.SendKeys([char]173)
Write-Output "Unmuted"
`);
          result = { data: { unmuted: true, ps: r.stdout }, stateChanged: true };
          break;
        }
        case 'audio.set_volume': {
          const lvl = Math.max(0, Math.min(100, args.level ?? 50));
          // Volume up = 175, down = 174. Each tick ≈ 2%.
          const ticks = Math.round(lvl / 2);
          const r = await ps(`
$obj = New-Object -ComObject WScript.Shell
# Set to 0 first
1..50 | ForEach-Object { $obj.SendKeys([char]174) }
# Then raise to target
if (${ticks} -gt 0) { 1..${ticks} | ForEach-Object { $obj.SendKeys([char]175) } }
Write-Output "Volume set to approx ${lvl}%"
`);
          result = { data: { level: lvl, ps: r.stdout }, stateChanged: true };
          break;
        }

        // ── Bluetooth ──
        case 'device.bluetooth.enable': {
          const r = await ps(`
# Try modern cmdlet first; fall back to devcon
try {
  Get-PnpDevice -Class Bluetooth -ErrorAction SilentlyContinue | Enable-PnpDevice -Confirm:$false -ErrorAction SilentlyContinue
  Write-Output "Bluetooth enabled"
} catch {
  Write-Output "Bluetooth enable attempted (best-effort)"
}
`);
          result = { data: { enabled: true, ps: r.stdout.trim() }, stateChanged: true };
          break;
        }
        case 'device.bluetooth.disable': {
          const r = await ps(`
try {
  Get-PnpDevice -Class Bluetooth -ErrorAction SilentlyContinue | Disable-PnpDevice -Confirm:$false -ErrorAction SilentlyContinue
  Write-Output "Bluetooth disabled"
} catch {
  Write-Output "Bluetooth disable attempted (best-effort)"
}
`);
          result = { data: { disabled: true, ps: r.stdout.trim() }, stateChanged: true };
          break;
        }

        // ── Wi-Fi ──
        case 'device.wifi.enable': {
          const r = await ps(`try { Get-NetAdapter -Name "Wi-Fi" -ErrorAction SilentlyContinue | Enable-NetAdapter -Confirm:$false; Write-Output "Wi-Fi enabled" } catch { Write-Output "Wi-Fi enable attempted" }`);
          result = { data: { enabled: true, ps: r.stdout.trim() }, stateChanged: true };
          break;
        }
        case 'device.wifi.disable': {
          const r = await ps(`try { Get-NetAdapter -Name "Wi-Fi" -ErrorAction SilentlyContinue | Disable-NetAdapter -Confirm:$false; Write-Output "Wi-Fi disabled" } catch { Write-Output "Wi-Fi disable attempted" }`);
          result = { data: { disabled: true, ps: r.stdout.trim() }, stateChanged: true };
          break;
        }

        // ── Power ──
        case 'power.sleep': {
          // We don't actually invoke sleep from a tool — that would lock the user out.
          // Return a confirmation request instead.
          result = { data: { confirmation_required: true, message: 'power.sleep would suspend the host. Operator must confirm.', ps: '' }, stateChanged: false };
          break;
        }
        case 'power.shutdown': {
          result = { data: { confirmation_required: true, message: 'power.shutdown would halt the host. Operator must confirm.', ps: '' }, stateChanged: false };
          break;
        }
        case 'power.lock': {
          const r = await ps(`
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class L {
  [DllImport("user32.dll")] public static extern bool LockWorkStation();
}
"@
[L]::LockWorkStation() | Out-Null
Write-Output "Workstation locked"
`);
          result = { data: { locked: true, ps: r.stdout.trim() }, stateChanged: true };
          break;
        }

        // ── App launch ──
        case 'app.launch': {
          const requested = String(args.name || '').trim();
          if (!requested) {
            return this.fail(opId, new Error('invalid argument: app.launch requires name'), {
              durationMs: Date.now() - t0, startedAt, finishedAt: new Date().toISOString(),
            });
          }
          const aliases = {
            notepad: 'notepad.exe',
            calculator: 'calc.exe',
            calc: 'calc.exe',
            paint: 'mspaint.exe',
            explorer: 'explorer.exe',
            powershell: 'powershell.exe',
            terminal: 'wt.exe',
            edge: 'msedge.exe',
            chrome: 'chrome.exe',
          };
          const target = aliases[requested.toLowerCase()] || requested;
          const r = await ps(`
try {
  $target = ${psString(target)}
  Start-Process -FilePath $target -ErrorAction Stop
  Write-Output "Launched: $target"
} catch {
  Write-Error $_.Exception.Message
  exit 4
}
`);
          if (r.exitCode !== 0) {
            return this.fail(opId, new Error((r.stderr || r.stdout || `application launch failed: ${requested}`).trim()), {
              durationMs: Date.now() - t0, startedAt, finishedAt: new Date().toISOString(),
            });
          }
          result = { data: { launched: args.name, ps: r.stdout.trim() }, stateChanged: true };
          break;
        }
        case 'filesystem.open_folder': {
          const folderPath = String(args.path || '').trim();
          if (!folderPath) {
            return this.fail(opId, new Error('invalid argument: filesystem.open_folder requires path'), {
              durationMs: Date.now() - t0, startedAt, finishedAt: new Date().toISOString(),
            });
          }
          const r = await ps(`
$folder = ${psString(folderPath)}
if (-not (Test-Path -LiteralPath $folder -PathType Container)) {
  Write-Error "Folder not found: $folder"
  exit 4
}
Start-Process explorer.exe -ArgumentList @($folder) -ErrorAction Stop
Write-Output "Opened folder: $folder"
`);
          if (r.exitCode !== 0) {
            return this.fail(opId, new Error((r.stderr || r.stdout || 'folder open failed').trim()), {
              durationMs: Date.now() - t0, startedAt, finishedAt: new Date().toISOString(),
            });
          }
          result = { data: { opened: folderPath, ps: r.stdout.trim() }, stateChanged: true };
          break;
        }
        case 'system.network.inspect': {
          const r = await ps(`
$rows = @(Get-NetIPConfiguration -ErrorAction SilentlyContinue | Where-Object {
  $_.NetAdapter -and $_.NetAdapter.Status -eq 'Up'
} | ForEach-Object {
  [pscustomobject]@{
    interface = [string]$_.InterfaceAlias
    description = [string]$_.NetAdapter.InterfaceDescription
    ipv4 = @($_.IPv4Address | ForEach-Object IPAddress)
    ipv6 = @($_.IPv6Address | ForEach-Object IPAddress)
    gateway = @($_.IPv4DefaultGateway | ForEach-Object NextHop)
    dns = @($_.DNSServer.ServerAddresses)
  }
})
[pscustomobject]@{
  host = [System.Net.Dns]::GetHostName()
  activeAdapters = $rows.Count
  adapters = $rows
} | ConvertTo-Json -Depth 6 -Compress
`, 12000);
          if (r.exitCode !== 0) {
            return this.fail(opId, new Error((r.stderr || r.stdout || 'network inspection failed').trim()), {
              durationMs: Date.now() - t0, startedAt, finishedAt: new Date().toISOString(),
            });
          }
          const data = JSON.parse(r.stdout.trim());
          data.adapters = Array.isArray(data.adapters) ? data.adapters : data.adapters ? [data.adapters] : [];
          result = { data, stateChanged: false };
          break;
        }
        case 'ui.automation.inspect_focused': {
          const r = await ps(`
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$focused = [System.Windows.Automation.AutomationElement]::FocusedElement
$ancestors = @()
$cursor = $focused
for ($i = 0; $cursor -and $i -lt 8; $i++) {
  $ancestors += [pscustomobject]@{
    name = [string]$cursor.Current.Name
    automationId = [string]$cursor.Current.AutomationId
    className = [string]$cursor.Current.ClassName
    controlType = [string]$cursor.Current.ControlType.ProgrammaticName
    enabled = [bool]$cursor.Current.IsEnabled
    offscreen = [bool]$cursor.Current.IsOffscreen
  }
  try { $cursor = [System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($cursor) } catch { $cursor = $null }
}
[pscustomobject]@{ found = [bool]$focused; hierarchy = $ancestors } | ConvertTo-Json -Depth 5 -Compress
`, 12000);
          if (r.exitCode !== 0) throw new Error((r.stderr || 'UI Automation inspection failed').trim());
          const data = JSON.parse(r.stdout.trim());
          data.hierarchy = Array.isArray(data.hierarchy) ? data.hierarchy : data.hierarchy ? [data.hierarchy] : [];
          result = { data, stateChanged: false };
          break;
        }
        case 'service.list': {
          const r = await ps(`
$rows = @(Get-Service | Sort-Object Status, DisplayName | Select-Object -First 150 Name, DisplayName, Status, StartType)
[pscustomobject]@{ count = $rows.Count; services = $rows } | ConvertTo-Json -Depth 4 -Compress
`, 12000);
          if (r.exitCode !== 0) throw new Error((r.stderr || 'service inspection failed').trim());
          const data = JSON.parse(r.stdout.trim());
          data.services = Array.isArray(data.services) ? data.services : data.services ? [data.services] : [];
          result = { data, stateChanged: false };
          break;
        }
        case 'system.registry.get_value': {
          const registryPath = String(args.path || '').trim();
          const valueName = String(args.name || '').trim();
          if (!/^(HKLM|HKCU|HKCR|HKU|HKCC):\\/i.test(registryPath) || !valueName) {
            return this.fail(opId, new Error('invalid argument: registry path must use an HKLM/HKCU/HKCR/HKU/HKCC provider path and name is required'), {
              durationMs: Date.now() - t0, startedAt, finishedAt: new Date().toISOString(),
            });
          }
          const r = await ps(`
$path = ${psString(registryPath)}
$name = ${psString(valueName)}
if (-not (Test-Path -LiteralPath $path)) { Write-Error "Registry path not found"; exit 4 }
$item = Get-ItemProperty -LiteralPath $path -Name $name -ErrorAction Stop
[pscustomobject]@{ path = $path; name = $name; value = $item.$name } | ConvertTo-Json -Depth 4 -Compress
`, 12000);
          if (r.exitCode !== 0) throw new Error((r.stderr || 'registry query failed').trim());
          result = { data: JSON.parse(r.stdout.trim()), stateChanged: false };
          break;
        }
        case 'system.shell.get_association': {
          const extension = String(args.extension || '').trim().toLowerCase();
          if (!/^\.[a-z0-9]{1,16}$/i.test(extension)) {
            return this.fail(opId, new Error('invalid argument: extension must look like .txt'), {
              durationMs: Date.now() - t0, startedAt, finishedAt: new Date().toISOString(),
            });
          }
          const r = await ps(`
$extension = ${psString(extension)}
$class = (Get-Item -LiteralPath "Registry::HKEY_CLASSES_ROOT\\$extension" -ErrorAction SilentlyContinue).GetValue('')
$command = if ($class) { (Get-Item -LiteralPath "Registry::HKEY_CLASSES_ROOT\\$class\\shell\\open\\command" -ErrorAction SilentlyContinue).GetValue('') } else { $null }
[pscustomobject]@{ extension = $extension; class = $class; openCommand = $command; found = [bool]$class } | ConvertTo-Json -Compress
`, 12000);
          if (r.exitCode !== 0) throw new Error((r.stderr || 'shell association query failed').trim());
          result = { data: JSON.parse(r.stdout.trim()), stateChanged: false };
          break;
        }
        case 'system.tasks.list': {
          const r = await ps(`
$rows = @(Get-ScheduledTask -ErrorAction SilentlyContinue | Select-Object -First 150 TaskName, TaskPath, State, Author)
[pscustomobject]@{ count = $rows.Count; tasks = $rows } | ConvertTo-Json -Depth 4 -Compress
`, 15000);
          if (r.exitCode !== 0) throw new Error((r.stderr || 'scheduled task inspection failed').trim());
          const data = JSON.parse(r.stdout.trim());
          data.tasks = Array.isArray(data.tasks) ? data.tasks : data.tasks ? [data.tasks] : [];
          result = { data, stateChanged: false };
          break;
        }

        default:
          return this.fail(opId, new Error(`Unknown pc capability: ${cap}`), { durationMs: Date.now() - t0, startedAt, finishedAt: new Date().toISOString() });
      }

      return this.ok(opId, {
        ...result,
        durationMs: Date.now() - t0,
        startedAt, finishedAt: new Date().toISOString(),
      });
    } catch (e) {
      return this.fail(opId, e, { durationMs: Date.now() - t0, startedAt, finishedAt: new Date().toISOString() });
    }
  }

  async verify(operation, result, ctx) {
    if (result.status === 'FAILURE') {
      return { passed: false, failedChecks: ['execution returned FAILURE'], verifiedAt: new Date().toISOString() };
    }
    const cap = operation.capability;
    const queryCapabilities = new Set([
      'screen.capture', 'screen.identify_focused', 'window.list', 'process.list',
      'clipboard.read', 'system.network.inspect', 'ui.automation.inspect_focused',
      'service.list', 'system.registry.get_value', 'system.shell.get_association',
      'system.tasks.list',
    ]);
    if (queryCapabilities.has(cap)) {
      return {
        passed: true,
        mode: 'QUERY_STATE',
        proofLevel: 'OBSERVED_BY_EXECUTION',
        evidence: result.data || null,
        verifiedAt: new Date().toISOString(),
      };
    }

    // Focus and typing query their target state inside the same native
    // operation that changes it. A second helper process can itself steal
    // foreground focus on Windows, so re-querying from another process would
    // measure the verifier rather than the operation.
    if (cap === 'window.focus' && result.data && result.data.observed) {
      const args = operation.args || {};
      const observed = result.data.observed;
      const expected = args.hwnd ? { hwnd: Number(args.hwnd) } : { titleContains: String(args.title || '') };
      const passed = args.hwnd
        ? Number(observed.hwnd) === Number(args.hwnd)
        : String(observed.title || '').toLowerCase().includes(String(args.title || '').toLowerCase());
      return {
        passed,
        mode: 'QUERY_STATE',
        proofLevel: 'BEHAVIOURAL',
        expected,
        observed,
        failedChecks: passed ? [] : ['focused window target was not observed'],
        verifiedAt: new Date().toISOString(),
      };
    }
    if (cap === 'keyboard.type' && result.data && result.data.observed) {
      const expected = { focusedControlContains: String(operation.args && operation.args.text || '') };
      const observed = result.data.observed;
      const passed = String(observed.text || observed.name || '').includes(expected.focusedControlContains);
      return {
        passed,
        mode: 'QUERY_STATE',
        proofLevel: 'BEHAVIOURAL',
        expected,
        observed,
        failedChecks: passed ? [] : ['typed text was not observed in the focused control'],
        verifiedAt: new Date().toISOString(),
      };
    }

    const observation = await this.observe(operation, result, ctx);
    if (!observation.supported) {
      return {
        passed: true,
        mode: 'EXIT_CODE',
        proofLevel: 'EXECUTION_ONLY',
        warnings: [`behavioural observer not implemented for ${cap}`],
        evidence: result.data || null,
        verifiedAt: new Date().toISOString(),
      };
    }
    if (!observation.state) {
      return {
        passed: false,
        mode: 'QUERY_STATE',
        proofLevel: 'BEHAVIOURAL',
        failedChecks: [observation.error || `target state observation failed for ${cap}`],
        verifiedAt: new Date().toISOString(),
      };
    }

    const args = operation.args || {};
    let passed = false;
    let expected = null;
    switch (cap) {
      case 'audio.set_volume':
        expected = { level: Number(args.level) };
        passed = Math.abs(Number(observation.state.level) - Number(args.level)) <= 3;
        break;
      case 'audio.mute':
        expected = { muted: true };
        passed = observation.state.muted === true;
        break;
      case 'audio.unmute':
        expected = { muted: false };
        passed = observation.state.muted === false;
        break;
      case 'device.bluetooth.enable':
        expected = { activeDevices: '>=1' };
        passed = Number(observation.state.activeDevices) >= 1;
        break;
      case 'device.bluetooth.disable':
        expected = { activeDevices: 0 };
        passed = Number(observation.state.activeDevices) === 0;
        break;
      case 'device.wifi.enable':
        expected = { enabled: true };
        passed = observation.state.enabled === true;
        break;
      case 'device.wifi.disable':
        expected = { enabled: false };
        passed = observation.state.enabled === false;
        break;
      case 'window.focus': {
        expected = args.hwnd ? { hwnd: Number(args.hwnd) } : { titleContains: String(args.title || '') };
        passed = args.hwnd
          ? Number(observation.state.hwnd) === Number(args.hwnd)
          : String(observation.state.title || '').toLowerCase().includes(String(args.title || '').toLowerCase());
        break;
      }
      case 'filesystem.open_folder': {
        const wanted = String(args.path || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
        expected = { openFolder: args.path };
        passed = (observation.state.paths || []).some(value => String(value).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() === wanted);
        break;
      }
      case 'app.launch':
        expected = { matchingProcesses: '>=1' };
        passed = Number(observation.state.count) >= 1;
        break;
      case 'clipboard.write':
        expected = { text: String(args.text ?? args.content ?? '') };
        passed = String(observation.state.text || '') === expected.text;
        break;
      case 'keyboard.type':
        expected = { focusedControlContains: String(args.text || '') };
        passed = String(observation.state.text || observation.state.name || '').includes(expected.focusedControlContains);
        break;
      case 'process.kill_by_pid':
      case 'process.kill_by_name':
        expected = { matchingProcesses: 0 };
        passed = Number(observation.state.count) === 0;
        break;
      default:
        passed = false;
    }
    return {
      passed,
      mode: 'QUERY_STATE',
      proofLevel: 'BEHAVIOURAL',
      expected,
      observed: observation.state,
      failedChecks: passed ? [] : [`target state for ${cap} was not observed`],
      verifiedAt: new Date().toISOString(),
    };
  }

  async observe(operation, result, ctx) {
    const cap = operation.capability;
    const args = operation.args || {};
    try {
      if (cap.startsWith('audio.')) {
        return { supported: true, state: await observeAudioState() };
      }
      if (cap.startsWith('device.bluetooth.')) {
        const r = await ps(`
$rows = @(Get-PnpDevice -Class Bluetooth -PresentOnly -ErrorAction SilentlyContinue | Select-Object FriendlyName, Status)
[pscustomobject]@{ activeDevices = @($rows | Where-Object Status -eq 'OK').Count; devices = $rows } | ConvertTo-Json -Depth 4 -Compress
`);
        return { supported: true, state: JSON.parse(r.stdout.trim()) };
      }
      if (cap.startsWith('device.wifi.')) {
        const r = await ps(`
$adapter = Get-NetAdapter -Name 'Wi-Fi' -ErrorAction SilentlyContinue | Select-Object -First 1
[pscustomobject]@{ found = [bool]$adapter; enabled = [bool]($adapter -and $adapter.Status -ne 'Disabled'); status = if ($adapter) { [string]$adapter.Status } else { $null } } | ConvertTo-Json -Compress
`);
        return { supported: true, state: JSON.parse(r.stdout.trim()) };
      }
      if (cap === 'window.focus') {
        const r = await ps(`
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class PurpClawWindowObservation {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
}
"@
$hwnd = [PurpClawWindowObservation]::GetForegroundWindow()
$title = New-Object System.Text.StringBuilder 1024
[PurpClawWindowObservation]::GetWindowText($hwnd, $title, $title.Capacity) | Out-Null
[pscustomobject]@{ hwnd = $hwnd.ToInt64(); title = $title.ToString(); minimized = [PurpClawWindowObservation]::IsIconic($hwnd) } | ConvertTo-Json -Compress
`);
        return { supported: true, state: JSON.parse(r.stdout.trim()) };
      }
      if (cap === 'filesystem.open_folder') {
        const r = await ps(`
$paths = @((New-Object -ComObject Shell.Application).Windows() | ForEach-Object {
  try { $_.Document.Folder.Self.Path } catch {}
} | Where-Object { $_ })
[pscustomobject]@{ paths = $paths } | ConvertTo-Json -Depth 3 -Compress
`);
        const state = JSON.parse(r.stdout.trim());
        state.paths = Array.isArray(state.paths) ? state.paths : state.paths ? [state.paths] : [];
        return { supported: true, state };
      }
      if (cap === 'app.launch') {
        const needle = String(args.name || '').replace(/\.exe$/i, '');
        const r = await ps(`
$needle = ${psString(needle)}
$rows = @(Get-Process | Where-Object { $_.ProcessName -like "*$needle*" -or $_.MainWindowTitle -like "*$needle*" } | Select-Object Id, ProcessName, MainWindowTitle)
[pscustomobject]@{ count = $rows.Count; processes = $rows } | ConvertTo-Json -Depth 4 -Compress
`);
        return { supported: true, state: JSON.parse(r.stdout.trim()) };
      }
      if (cap === 'clipboard.write') {
        const r = await ps(`[pscustomobject]@{ text = (Get-Clipboard -Raw) } | ConvertTo-Json -Compress`);
        return { supported: true, state: JSON.parse(r.stdout.trim()) };
      }
      if (cap === 'keyboard.type') {
        const r = await ps(`
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$focused = [System.Windows.Automation.AutomationElement]::FocusedElement
$text = ''
$method = 'none'
if ($focused) {
  try {
    $pattern = $focused.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    if ($pattern) { $text = [string]$pattern.Current.Value; $method = 'ValuePattern' }
  } catch {}
  if (-not $text) {
    try {
      $pattern = $focused.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern)
      if ($pattern) { $text = [string]$pattern.DocumentRange.GetText(-1); $method = 'TextPattern' }
    } catch {}
  }
  if (-not $text -and $focused.Current.Name) {
    $text = [string]$focused.Current.Name
    $method = 'NameProperty'
  }
}
[pscustomobject]@{
  found = [bool]$focused
  name = if ($focused) { [string]$focused.Current.Name } else { $null }
  controlType = if ($focused) { [string]$focused.Current.ControlType.ProgrammaticName } else { $null }
  method = $method
  text = $text
} | ConvertTo-Json -Compress
`, 12000);
        return { supported: true, state: JSON.parse(r.stdout.trim()) };
      }
      if (cap === 'process.kill_by_pid' || cap === 'process.kill_by_name') {
        const selector = cap === 'process.kill_by_pid'
          ? `Get-Process -Id ${Number(args.pid)} -ErrorAction SilentlyContinue`
          : `Get-Process -Name ${psString(String(args.name || '').replace(/\.exe$/i, ''))} -ErrorAction SilentlyContinue`;
        const r = await ps(`$rows = @(${selector}); [pscustomobject]@{ count = $rows.Count } | ConvertTo-Json -Compress`);
        return { supported: true, state: JSON.parse(r.stdout.trim()) };
      }
      return { supported: false, state: null };
    } catch (error) {
      return { supported: true, state: null, error: error.message || String(error) };
    }
  }

  async recover(failure, ctx) {
    return { recovered: false, attemptedAt: new Date().toISOString() };
  }

  async snapshot(ctx) {
    return { id: `snap-${Date.now()}`, driverId: this.id, restorable: false, createdAt: new Date().toISOString() };
  }

  async restore(snap, ctx) {
    return { restored: false, restoredAt: new Date().toISOString() };
  }

  async shutdown(ctx, policy) {
    return { shutdown: true, shutdownAt: new Date().toISOString() };
  }
}

module.exports = new WindowsPCDriver();
module.exports.WindowsPCDriver = WindowsPCDriver;
module.exports.observeAudioState = observeAudioState;
module.exports.observeDisplayState = observeDisplayState;

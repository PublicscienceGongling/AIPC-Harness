# Type text or press key combinations with SendInput, then report what was sent.
#
# The caller owns the red lock frame; this script only injects input.
# `type` sends Unicode key events (no IME involved), so any character the
# foreground window accepts as WM_CHAR arrives literally. `press` and `hold`
# use virtual-key events for named keys and combos such as ctrl+shift+s.
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('type', 'press', 'hold')]
  [string]$Action,
  [string]$Text = '',
  [string]$Keys = '',
  [int]$DurationMs = 80,
  [int]$Repeat = 1,
  [int]$InterKeyMs = 8,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class DshKeyboardNative {
    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hwnd, StringBuilder text, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLengthW(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT {
        public uint type;
        public InputUnion u;
    }
    [StructLayout(LayoutKind.Explicit)]
    public struct InputUnion {
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public MOUSEINPUT mi;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    public const uint INPUT_KEYBOARD = 1;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint KEYEVENTF_UNICODE = 0x0004;

    public static INPUT Unicode(ushort code, bool up) {
        INPUT input = new INPUT();
        input.type = INPUT_KEYBOARD;
        input.u.ki.wVk = 0;
        input.u.ki.wScan = code;
        input.u.ki.dwFlags = KEYEVENTF_UNICODE | (up ? KEYEVENTF_KEYUP : 0);
        return input;
    }

    public static INPUT VirtualKey(ushort vk, bool up) {
        INPUT input = new INPUT();
        input.type = INPUT_KEYBOARD;
        input.u.ki.wVk = vk;
        input.u.ki.wScan = 0;
        input.u.ki.dwFlags = up ? KEYEVENTF_KEYUP : 0;
        return input;
    }
}
'@

# Named keys. Anything else must be a single printable character.
$VirtualKeys = @{
  'backspace' = 0x08; 'tab' = 0x09; 'enter' = 0x0D; 'return' = 0x0D; 'shift' = 0x10
  'ctrl' = 0x11; 'control' = 0x11; 'alt' = 0x12; 'pause' = 0x13; 'capslock' = 0x14
  'esc' = 0x1B; 'escape' = 0x1B; 'space' = 0x20; 'pageup' = 0x21; 'pgup' = 0x21
  'pagedown' = 0x22; 'pgdn' = 0x22; 'end' = 0x23; 'home' = 0x24; 'left' = 0x25
  'up' = 0x26; 'right' = 0x27; 'down' = 0x28; 'printscreen' = 0x2C; 'prtsc' = 0x2C
  'insert' = 0x2D; 'ins' = 0x2D; 'delete' = 0x2E; 'del' = 0x2E; 'win' = 0x5B
  'lwin' = 0x5B; 'apps' = 0x5D; 'numlock' = 0x90; 'scrolllock' = 0x91
  'minus' = 0xBD; 'plus' = 0xBB; 'comma' = 0xBC; 'period' = 0xBE; 'slash' = 0xBF
  'semicolon' = 0xBA; 'quote' = 0xDE; 'backtick' = 0xC0; 'lbracket' = 0xDB
  'rbracket' = 0xDD; 'backslash' = 0xDC
}
for ($i = 0; $i -lt 26; $i++) { $VirtualKeys[[string][char](65 + $i)] = 65 + $i }
for ($i = 0; $i -lt 10; $i++) { $VirtualKeys[[string][char](48 + $i)] = 48 + $i }
for ($i = 1; $i -le 24; $i++) { $VirtualKeys["f$i"] = 0x6F + $i }

function Resolve-VirtualKey([string]$name) {
  $key = $name.Trim().ToLowerInvariant()
  if ($VirtualKeys.ContainsKey($key)) { return [uint16]$VirtualKeys[$key] }
  if ($key.Length -eq 1) {
    $upper = [char]::ToUpperInvariant($key[0])
    if ($VirtualKeys.ContainsKey([string]$upper)) { return [uint16]$VirtualKeys[[string]$upper] }
  }
  throw "unknown key name '$name'; use letters, digits, F1-F24, enter/tab/esc/space/arrows or a modifier combo such as ctrl+shift+s"
}

function Send-Inputs([DshKeyboardNative+INPUT[]]$inputs) {
  if ($DryRun) { return }
  if ($inputs.Length -eq 0) { return }
  $sent = [DshKeyboardNative]::SendInput([uint32]$inputs.Length, $inputs, [Runtime.InteropServices.Marshal]::SizeOf([type][DshKeyboardNative+INPUT]))
  if ($sent -ne $inputs.Length) { throw "SendInput accepted $sent of $($inputs.Length) events (another process may hold the input desktop)" }
}

$sw = [System.Diagnostics.Stopwatch]::StartNew()
$charsTyped = 0
$comboText = ''

try {
  switch ($Action) {
    'type' {
      if ($Text.Length -eq 0) { throw 'type requires non-empty text' }
      foreach ($char in $Text.ToCharArray()) {
        switch ($char) {
          "`r" { continue }
          "`n" {
            Send-Inputs @([DshKeyboardNative]::VirtualKey(0x0D, $false), [DshKeyboardNative]::VirtualKey(0x0D, $true))
            $charsTyped++
          }
          "`t" {
            Send-Inputs @([DshKeyboardNative]::VirtualKey(0x09, $false), [DshKeyboardNative]::VirtualKey(0x09, $true))
            $charsTyped++
          }
          default {
            $code = [uint16][char]$char
            Send-Inputs @([DshKeyboardNative]::Unicode($code, $false), [DshKeyboardNative]::Unicode($code, $true))
            $charsTyped++
          }
        }
        if ($InterKeyMs -gt 0) { Start-Sleep -Milliseconds $InterKeyMs }
      }
      $comboText = "typed $charsTyped character(s)"
    }

    'press' {
      if ($Keys.Length -eq 0) { throw 'press requires keys, for example "ctrl+s" or "enter"' }
      $parts = @($Keys.Split('+') | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
      if ($parts.Count -eq 0) { throw 'press requires at least one key name' }
      $virtualKeys = @($parts | ForEach-Object { Resolve-VirtualKey $_ })
      for ($round = 0; $round -lt [Math]::Max(1, $Repeat); $round++) {
        $events = New-Object System.Collections.Generic.List[DshKeyboardNative+INPUT]
        foreach ($vk in $virtualKeys) { $events.Add([DshKeyboardNative]::VirtualKey($vk, $false)) }
        for ($i = $virtualKeys.Count - 1; $i -ge 0; $i--) { $events.Add([DshKeyboardNative]::VirtualKey($virtualKeys[$i], $true)) }
        Send-Inputs $events.ToArray()
        if ($round -lt $Repeat - 1) { Start-Sleep -Milliseconds 90 }
      }
      $comboText = "pressed $Keys x$([Math]::Max(1, $Repeat))"
    }

    'hold' {
      if ($Keys.Length -eq 0) { throw 'hold requires a key name' }
      $vk = Resolve-VirtualKey $Keys
      Send-Inputs @([DshKeyboardNative]::VirtualKey($vk, $false))
      Start-Sleep -Milliseconds ([Math]::Max(10, $DurationMs))
      Send-Inputs @([DshKeyboardNative]::VirtualKey($vk, $true))
      $comboText = "held $Keys for $([Math]::Max(10, $DurationMs)) ms"
    }
  }
} catch {
  $failure = [ordered]@{ ok = $false; action = $Action; error = $_.Exception.Message }
  Write-Output ($failure | ConvertTo-Json -Compress -Depth 4)
  exit 1
}

$sw.Stop()
$foregroundTitle = ''
$foregroundProcess = ''
try {
  $hwnd = [DshKeyboardNative]::GetForegroundWindow()
  if ($hwnd -ne [IntPtr]::Zero) {
    $len = [DshKeyboardNative]::GetWindowTextLengthW($hwnd)
    $sb = New-Object System.Text.StringBuilder([Math]::Max($len + 1, 2))
    [void][DshKeyboardNative]::GetWindowTextW($hwnd, $sb, $sb.Capacity)
    $foregroundTitle = $sb.ToString()
    $procId = [uint32]0
    [void][DshKeyboardNative]::GetWindowThreadProcessId($hwnd, [ref]$procId)
    try { $foregroundProcess = (Get-Process -Id $procId -ErrorAction Stop).ProcessName + '.exe' } catch { }
  }
} catch { }

$result = [ordered]@{
  ok = $true
  action = $Action
  dispatched = $true
  detail = $comboText
  charsTyped = $charsTyped
  dryRun = [bool]$DryRun
  preview = ($(if ($Action -eq 'type') { $Text } else { $Keys }))
  foregroundTitle = $foregroundTitle
  foregroundProcess = $foregroundProcess
  elapsedMs = $sw.ElapsedMilliseconds
}
Write-Output ($result | ConvertTo-Json -Compress -Depth 4)

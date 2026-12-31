# Type text, press keys, or use the clipboard, then report what was sent as JSON.
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('type', 'press', 'hold', 'key_down', 'key_up', 'clipboard_get', 'clipboard_set')]
  [string]$Action,
  [string]$Text = '',
  [string]$Keys = '',
  [int]$DurationMs = 80,
  [int]$Repeat = 1,
  [int]$InterKeyMs = -1,
  [ValidateSet('auto', 'unicode', 'clipboard')][string]$Method = 'auto',
  [switch]$Clear,
  [ValidateSet('none', 'enter', 'tab')][string]$Submit = 'none',
  [int]$MinDelayMs = 25,
  [int]$MaxDelayMs = 70,
  [int]$KeyHoldMs = 35,
  [int]$ComboGapMs = 20,
  [int]$PasteThreshold = 40,
  [switch]$RestoreClipboard,
  [string]$PauseFile = '',
  [int]$UserIdleMs = 0,
  [int]$UserWaitMs = 0,
  [string]$ExpectTitle = '',
  [string]$ExpectProcess = '',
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
    [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
    [DllImport("kernel32.dll")] public static extern uint GetTickCount();
    [DllImport("winmm.dll")] public static extern uint timeBeginPeriod(uint ms);
    [DllImport("winmm.dll")] public static extern uint timeEndPeriod(uint ms);

    [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public InputUnion u; }
    [StructLayout(LayoutKind.Explicit)] public struct InputUnion {
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public MOUSEINPUT mi;
    }
    [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT {
        public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
    }
    [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT {
        public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
    }
    [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }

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
    public static uint IdleMs() {
        LASTINPUTINFO info = new LASTINPUTINFO();
        info.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
        if (!GetLastInputInfo(ref info)) return 0;
        return unchecked((uint)(GetTickCount() - info.dwTime));
    }
}
'@

try { [void][DshKeyboardNative]::timeBeginPeriod(1) } catch { }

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
  throw "unknown key name '$name'"
}

function Send-Inputs([DshKeyboardNative+INPUT[]]$inputs) {
  if ($DryRun) { return }
  if ($inputs.Length -eq 0) { return }
  $sent = [DshKeyboardNative]::SendInput([uint32]$inputs.Length, $inputs, [Runtime.InteropServices.Marshal]::SizeOf([type][DshKeyboardNative+INPUT]))
  if ($sent -ne $inputs.Length) { throw "SendInput accepted $sent of $($inputs.Length) events (another process may hold the input desktop)" }
}

function Press-Key([uint16]$vk, [int]$holdMs) {
  Send-Inputs @([DshKeyboardNative]::VirtualKey($vk, $false))
  Start-Sleep -Milliseconds ([Math]::Max(10, $holdMs))
  Send-Inputs @([DshKeyboardNative]::VirtualKey($vk, $true))
}

function Get-ForegroundInfo {
  $info = @{ title = ''; process = '' }
  try {
    $hwnd = [DshKeyboardNative]::GetForegroundWindow()
    if ($hwnd -ne [IntPtr]::Zero) {
      $len = [DshKeyboardNative]::GetWindowTextLengthW($hwnd)
      $sb = New-Object System.Text.StringBuilder([Math]::Max($len + 1, 2))
      [void][DshKeyboardNative]::GetWindowTextW($hwnd, $sb, $sb.Capacity)
      $info.title = $sb.ToString()
      $procId = [uint32]0
      [void][DshKeyboardNative]::GetWindowThreadProcessId($hwnd, [ref]$procId)
      try { $info.process = (Get-Process -Id $procId -ErrorAction Stop).ProcessName + '.exe' } catch { }
    }
  } catch { }
  return $info
}

$beforeInfo = Get-ForegroundInfo
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$charsTyped = 0
$comboText = ''
$blocked = $false
$reason = ''
$waitedMs = 0
$clipboardText = ''
$methodUsed = $Method

try {
  if (-not $DryRun -and $PauseFile -ne '' -and (Test-Path -LiteralPath $PauseFile)) {
    $blocked = $true; $reason = 'paused-by-user'
  }
  if (-not $blocked -and -not $DryRun -and $UserIdleMs -gt 0) {
    $gate = [System.Diagnostics.Stopwatch]::StartNew()
    while ([DshKeyboardNative]::IdleMs() -lt $UserIdleMs) {
      if ($gate.ElapsedMilliseconds -ge $UserWaitMs) { $blocked = $true; $reason = 'user-active'; break }
      Start-Sleep -Milliseconds 40
    }
    $waitedMs = [int]$gate.ElapsedMilliseconds
  }
  if (-not $blocked -and -not $DryRun) {
    $fgNow = Get-ForegroundInfo
    if ($ExpectTitle -ne '' -and ($fgNow.title -notlike "*$ExpectTitle*")) {
      $blocked = $true; $reason = 'foreground-title-mismatch'
    } elseif ($ExpectProcess -ne '' -and $fgNow.process.ToLowerInvariant() -ne $ExpectProcess.ToLowerInvariant()) {
      $blocked = $true; $reason = 'foreground-process-mismatch'
    }
  }

  if ($blocked) {
    $comboText = "blocked: $reason"
  } else {
    switch ($Action) {
      'clipboard_get' {
        $clipboardText = ''
        try { $clipboardText = [string](Get-Clipboard -Raw -ErrorAction Stop) } catch { }
        $comboText = "clipboard has $($clipboardText.Length) character(s)"
      }
      'clipboard_set' {
        Set-Clipboard -Value $Text
        $comboText = "clipboard set ($($Text.Length) chars)"
      }
      'type' {
        if ($Text.Length -eq 0) { throw 'type requires non-empty text' }
        $hasAscii = ($Text -match '[\x20-\x7E]')
        $useClipboard = ($Method -eq 'clipboard') -or ($Method -eq 'auto' -and ($Text.Length -gt $PasteThreshold -or $hasAscii))
        if ($useClipboard) {
          $oldClip = $null
          if ($RestoreClipboard) { try { $oldClip = Get-Clipboard -Raw -ErrorAction Stop } catch { $oldClip = $null } }
          Set-Clipboard -Value $Text
          Start-Sleep -Milliseconds 60
          if ($Clear) {
            Send-Inputs @([DshKeyboardNative]::VirtualKey(0x11, $false))
            Start-Sleep -Milliseconds 20
            Send-Inputs @([DshKeyboardNative]::VirtualKey(0x41, $false), [DshKeyboardNative]::VirtualKey(0x41, $true))
            Start-Sleep -Milliseconds 20
            Send-Inputs @([DshKeyboardNative]::VirtualKey(0x2E, $false), [DshKeyboardNative]::VirtualKey(0x2E, $true))
            Start-Sleep -Milliseconds 30
            Send-Inputs @([DshKeyboardNative]::VirtualKey(0x11, $true))
            Start-Sleep -Milliseconds 40
          }
          Send-Inputs @([DshKeyboardNative]::VirtualKey(0x11, $false))
          Start-Sleep -Milliseconds 20
          Send-Inputs @([DshKeyboardNative]::VirtualKey(0x56, $false), [DshKeyboardNative]::VirtualKey(0x56, $true))
          Start-Sleep -Milliseconds 20
          Send-Inputs @([DshKeyboardNative]::VirtualKey(0x11, $true))
          Start-Sleep -Milliseconds 80
          if ($RestoreClipboard -and $oldClip -ne $null) {
            try { Set-Clipboard -Value $oldClip } catch { }
          }
          $charsTyped = $Text.Length
          $methodUsed = 'clipboard'
          $comboText = "pasted $($Text.Length) character(s) via clipboard"
        } else {
          if ($Clear) {
            Send-Inputs @([DshKeyboardNative]::VirtualKey(0x11, $false))
            Start-Sleep -Milliseconds 20
            Send-Inputs @([DshKeyboardNative]::VirtualKey(0x41, $false), [DshKeyboardNative]::VirtualKey(0x41, $true))
            Start-Sleep -Milliseconds 20
            Send-Inputs @([DshKeyboardNative]::VirtualKey(0x2E, $false), [DshKeyboardNative]::VirtualKey(0x2E, $true))
            Start-Sleep -Milliseconds 30
            Send-Inputs @([DshKeyboardNative]::VirtualKey(0x11, $true))
            Start-Sleep -Milliseconds 40
          }
          $minD = [Math]::Max(0, [Math]::Min($MinDelayMs, $MaxDelayMs))
          $maxD = [Math]::Max($minD, $MaxDelayMs)
          foreach ($char in $Text.ToCharArray()) {
            switch ($char) {
              "`r" { continue }
              "`n" { Press-Key 0x0D ([Math]::Max(20, $KeyHoldMs)) }
              "`t" { Press-Key 0x09 ([Math]::Max(20, $KeyHoldMs)) }
              default {
                $code = [uint16][char]$char
                Send-Inputs @([DshKeyboardNative]::Unicode($code, $false))
                Start-Sleep -Milliseconds ([Math]::Max(10, $KeyHoldMs))
                Send-Inputs @([DshKeyboardNative]::Unicode($code, $true))
              }
            }
            $charsTyped++
            $delay = Get-Random -Minimum ($minD + 1) -Maximum ($maxD + 1)
            if ([char]::IsWhiteSpace($char) -or [char]::IsPunctuation($char)) { $delay += 50 }
            Start-Sleep -Milliseconds $delay
          }
          $methodUsed = 'unicode'
          $comboText = "typed $charsTyped character(s)"
        }
        if ($Submit -eq 'enter') {
          Press-Key 0x0D ([Math]::Max(20, $KeyHoldMs))
          Start-Sleep -Milliseconds 40
        } elseif ($Submit -eq 'tab') {
          Press-Key 0x09 ([Math]::Max(20, $KeyHoldMs))
          Start-Sleep -Milliseconds 40
        }
      }
      'press' {
        if ($Keys.Length -eq 0) { throw 'press requires keys, for example "ctrl+s" or "enter"' }
        $parts = @($Keys.Split('+') | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
        if ($parts.Count -eq 0) { throw 'press requires at least one key name' }
        $virtualKeys = @($parts | ForEach-Object { Resolve-VirtualKey $_ })
        for ($round = 0; $round -lt [Math]::Max(1, $Repeat); $round++) {
          foreach ($vk in $virtualKeys) {
            Send-Inputs @([DshKeyboardNative]::VirtualKey($vk, $false))
            Start-Sleep -Milliseconds ([Math]::Max(5, $ComboGapMs))
          }
          Start-Sleep -Milliseconds ([Math]::Max(15, $KeyHoldMs))
          for ($i = $virtualKeys.Count - 1; $i -ge 0; $i--) {
            Send-Inputs @([DshKeyboardNative]::VirtualKey($virtualKeys[$i], $true))
            Start-Sleep -Milliseconds ([Math]::Max(5, $ComboGapMs))
          }
          if ($round -lt $Repeat - 1) { Start-Sleep -Milliseconds (90 + (Get-Random -Minimum 0 -Maximum 40)) }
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
      'key_down' {
        if ($Keys.Length -eq 0) { throw 'key_down requires a key name' }
        $vk = Resolve-VirtualKey $Keys
        Send-Inputs @([DshKeyboardNative]::VirtualKey($vk, $false))
        $comboText = "key down: $Keys"
      }
      'key_up' {
        if ($Keys.Length -eq 0) { throw 'key_up requires a key name' }
        $vk = Resolve-VirtualKey $Keys
        Send-Inputs @([DshKeyboardNative]::VirtualKey($vk, $true))
        $comboText = "key up: $Keys"
      }
      default { throw "unknown action $Action" }
    }
  }
} catch {
  try { [void][DshKeyboardNative]::timeEndPeriod(1) } catch { }
  $failure = [ordered]@{ ok = $false; action = $Action; error = $_.Exception.Message }
  Write-Output ($failure | ConvertTo-Json -Compress -Depth 4)
  exit 1
}

$sw.Stop()
$fg = Get-ForegroundInfo
$result = [ordered]@{
  ok = $true
  action = $Action
  blocked = $blocked
  reason = $reason
  waitedMs = $waitedMs
  dispatched = (-not $blocked)
  detail = $comboText
  charsTyped = $charsTyped
  method = $methodUsed
  clipboardText = $clipboardText
  dryRun = [bool]$DryRun
  preview = ($(if ($Action -eq 'type') { $Text } else { $Keys }))
  foregroundTitle = $fg.title
  foregroundProcess = $fg.process
  foregroundBeforeTitle = $beforeInfo.title
  foregroundBeforeProcess = $beforeInfo.process
  elapsedMs = $sw.ElapsedMilliseconds
}
try { [void][DshKeyboardNative]::timeEndPeriod(1) } catch { }
Write-Output ($result | ConvertTo-Json -Compress -Depth 4)

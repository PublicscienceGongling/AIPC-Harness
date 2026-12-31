# Dispatch one pointer action in virtual-screen physical pixels and report JSON.
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('position', 'move', 'click', 'double_click', 'right_click', 'middle_click', 'drag', 'scroll')]
  [string]$Action,
  [int]$X = 0,
  [int]$Y = 0,
  [switch]$HasPoint,
  [int]$ToX = 0,
  [int]$ToY = 0,
  [switch]$HasTarget,
  [int]$Steps = 0,
  [int]$HoldMs = 0,
  [int]$Wheel = 0,
  [switch]$Horizontal,
  [string]$Modifiers = '',
  [switch]$DryRun,
  [int]$DurationMs = -1,
  [int]$HoverMs = 100,
  [int]$PressMs = 50,
  [int]$DoubleClickGapMs = 130,
  [int]$DragHoldMs = 100,
  [int]$ScrollStepMs = 25,
  [string]$PauseFile = '',
  [int]$UserIdleMs = 0,
  [int]$UserWaitMs = 0
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class DshPointerNative {
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll", SetLastError = true)] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll", SetLastError = true)] public static extern bool GetCursorPos(out POINT point);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, int data, IntPtr extra);
    [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint flags, UIntPtr extra);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hwnd, StringBuilder text, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLengthW(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
    [DllImport("kernel32.dll")] public static extern uint GetTickCount();
    [DllImport("winmm.dll")] public static extern uint timeBeginPeriod(uint ms);
    [DllImport("winmm.dll")] public static extern uint timeEndPeriod(uint ms);
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }

    public static uint IdleMs() {
        LASTINPUTINFO info = new LASTINPUTINFO();
        info.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
        if (!GetLastInputInfo(ref info)) return 0;
        return unchecked((uint)(GetTickCount() - info.dwTime));
    }
}
'@

try {
  if (-not [DshPointerNative]::SetProcessDpiAwarenessContext([IntPtr]-4)) {
    [void][DshPointerNative]::SetProcessDPIAware()
  }
} catch { }
try { [void][DshPointerNative]::timeBeginPeriod(1) } catch { }

$MOUSEEVENTF_LEFTDOWN = 0x0002; $MOUSEEVENTF_LEFTUP = 0x0004
$MOUSEEVENTF_RIGHTDOWN = 0x0008; $MOUSEEVENTF_RIGHTUP = 0x0010
$MOUSEEVENTF_MIDDLEDOWN = 0x0020; $MOUSEEVENTF_MIDDLEUP = 0x0040
$MOUSEEVENTF_WHEEL = 0x0800; $MOUSEEVENTF_HWHEEL = 0x01000
$KEYEVENTF_KEYUP = 0x0002

$ModifierVk = @{ 'ctrl' = 0x11; 'shift' = 0x10; 'alt' = 0x12; 'win' = 0x5B }
$modList = @()
if ($Modifiers -ne '') {
  foreach ($m in ($Modifiers -split '[,+]')) {
    $k = $m.Trim().ToLowerInvariant()
    if ($k -eq '') { continue }
    if ($ModifierVk.ContainsKey($k)) { $modList += $ModifierVk[$k] }
  }
}

$sw = [System.Diagnostics.Stopwatch]::StartNew()
$moved = $true
$dispatched = $false
$detail = ''
$blocked = $false
$reason = ''
$waitedMs = 0

function Get-Cursor {
  $p = New-Object DshPointerNative+POINT
  [void][DshPointerNative]::GetCursorPos([ref]$p)
  return $p
}

function Get-ForegroundInfo {
  $r = @{ title = ''; process = '' }
  try {
    $h = [DshPointerNative]::GetForegroundWindow()
    if ($h -ne [IntPtr]::Zero) {
      $len = [DshPointerNative]::GetWindowTextLengthW($h)
      $sb = New-Object System.Text.StringBuilder([Math]::Max($len + 1, 2))
      [void][DshPointerNative]::GetWindowTextW($h, $sb, $sb.Capacity)
      $r.title = $sb.ToString()
      $pr = [uint32]0
      [void][DshPointerNative]::GetWindowThreadProcessId($h, [ref]$pr)
      try { $r.process = (Get-Process -Id $pr -ErrorAction Stop).ProcessName + '.exe' } catch { }
    }
  } catch { }
  return $r
}

function Wait-UserGate {
  if ($PauseFile -ne '' -and (Test-Path -LiteralPath $PauseFile)) {
    $script:blocked = $true; $script:reason = 'paused-by-user'
    return $false
  }
  if ($UserIdleMs -gt 0) {
    $start = [System.Diagnostics.Stopwatch]::StartNew()
    while ([DshPointerNative]::IdleMs() -lt $UserIdleMs) {
      if ($start.ElapsedMilliseconds -ge $UserWaitMs) {
        $script:blocked = $true; $script:reason = 'user-active'
        $script:waitedMs = [int]$start.ElapsedMilliseconds
        return $false
      }
      Start-Sleep -Milliseconds 40
    }
    $script:waitedMs = [int]$start.ElapsedMilliseconds
  }
  return $true
}

function Ease-InOut([double]$t) {
  if ($t -lt 0.5) { return 4.0 * $t * $t * $t }
  $u = -2.0 * $t + 2.0
  return 1.0 - ($u * $u * $u) / 2.0
}

function Move-Pointer([int]$px, [int]$py, [int]$stepCount, [int]$duration) {
  if ($DryRun) { return $true }
  $cur = Get-Cursor
  $fromX = $cur.X; $fromY = $cur.Y
  if ($stepCount -gt 1) {
    for ($i = 1; $i -le $stepCount; $i++) {
      $t = $i / [double]$stepCount
      $nx = [int][Math]::Round($fromX + ($px - $fromX) * $t)
      $ny = [int][Math]::Round($fromY + ($py - $fromY) * $t)
      if (-not [DshPointerNative]::SetCursorPos($nx, $ny)) { return $false }
      Start-Sleep -Milliseconds 8
    }
    return $true
  }
  if ($duration -lt 0) {
    $dist = [Math]::Sqrt(($px - $fromX) * ($px - $fromX) + ($py - $fromY) * ($py - $fromY))
    $duration = [int][Math]::Max(90, [Math]::Min(450, 90 + 180 * $dist / 600))
  }
  if ($duration -le 0) { return [DshPointerNative]::SetCursorPos($px, $py) }
  $steps = [Math]::Max(2, [int][Math]::Round($duration / 16.0))
  $clock = [System.Diagnostics.Stopwatch]::StartNew()
  for ($i = 1; $i -le $steps; $i++) {
    $t = $i / [double]$steps
    $e = Ease-InOut $t
    $nx = [int][Math]::Round($fromX + ($px - $fromX) * $e)
    $ny = [int][Math]::Round($fromY + ($py - $fromY) * $e)
    if (-not [DshPointerNative]::SetCursorPos($nx, $ny)) { return $false }
    $target = [int][Math]::Round($duration * $t)
    while ($clock.ElapsedMilliseconds -lt $target) { Start-Sleep -Milliseconds 1 }
  }
  [void][DshPointerNative]::SetCursorPos($px, $py)
  return $true
}

function Enter-Modifiers {
  if ($DryRun) { return }
  foreach ($vk in $modList) { [DshPointerNative]::keybd_event([byte]$vk, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 12 }
}
function Exit-Modifiers {
  if ($DryRun) { return }
  for ($i = $modList.Count - 1; $i -ge 0; $i--) { [DshPointerNative]::keybd_event([byte]$modList[$i], 0, $KEYEVENTF_KEYUP, [UIntPtr]::Zero); Start-Sleep -Milliseconds 12 }
}

function Invoke-Click([string]$button, [int]$count) {
  if ($DryRun) { return }
  $down, $up = switch ($button) {
    'right' { $script:MOUSEEVENTF_RIGHTDOWN, $script:MOUSEEVENTF_RIGHTUP }
    'middle' { $script:MOUSEEVENTF_MIDDLEDOWN, $script:MOUSEEVENTF_MIDDLEUP }
    default { $script:MOUSEEVENTF_LEFTDOWN, $script:MOUSEEVENTF_LEFTUP }
  }
  for ($i = 0; $i -lt $count; $i++) {
    [void][DshPointerNative]::mouse_event($down, 0, 0, 0, [IntPtr]::Zero)
    Start-Sleep -Milliseconds ([Math]::Max(20, $PressMs))
    [void][DshPointerNative]::mouse_event($up, 0, 0, 0, [IntPtr]::Zero)
    if ($i -lt $count - 1) { Start-Sleep -Milliseconds ([Math]::Max(60, $DoubleClickGapMs)) }
  }
}

$startPos = Get-Cursor
$fromX = $startPos.X; $fromY = $startPos.Y
$fgBefore = Get-ForegroundInfo

try {
  if ($Action -ne 'position' -and -not $DryRun) {
    if (-not (Wait-UserGate)) {
      $out = [ordered]@{
        ok = $true; action = $Action; blocked = $true; reason = $reason; waitedMs = $waitedMs
        dispatched = $false; moved = $false; dryRun = $false; detail = "blocked: $reason"
        fromX = $fromX; fromY = $fromY; cursorX = $fromX; cursorY = $fromY
        foregroundTitle = $fgBefore.title; foregroundProcess = $fgBefore.process
        foregroundBeforeTitle = $fgBefore.title; foregroundBeforeProcess = $fgBefore.process
        elapsedMs = $sw.ElapsedMilliseconds; wheelUnits = 0
      }
      Write-Output ($out | ConvertTo-Json -Compress -Depth 4)
      exit 0
    }
  }

  switch ($Action) {
    'position' { $dispatched = $true }
    'move' {
      if (-not $HasPoint) { throw 'move requires x and y' }
      $moved = Move-Pointer $X $Y $Steps $DurationMs
      $dispatched = $true
      $detail = "moved to $X,$Y"
    }
    'click' { $button = 'left'; $count = 1 }
    'double_click' { $button = 'left'; $count = 2 }
    'right_click' { $button = 'right'; $count = 1 }
    'middle_click' { $button = 'middle'; $count = 1 }
    'drag' {
      if (-not $HasPoint -or -not $HasTarget) { throw 'drag requires x, y, to_x and to_y' }
      $moved = Move-Pointer $X $Y 0 $DurationMs
      Start-Sleep -Milliseconds ([Math]::Max(20, $HoverMs))
      Enter-Modifiers
      if (-not $DryRun) { [void][DshPointerNative]::mouse_event($MOUSEEVENTF_LEFTDOWN, 0, 0, 0, [IntPtr]::Zero) }
      Start-Sleep -Milliseconds ([Math]::Max(20, $DragHoldMs))
      [void](Move-Pointer $ToX $ToY 0 $DurationMs)
      Start-Sleep -Milliseconds ([Math]::Max(20, $DragHoldMs))
      if (-not $DryRun) { [void][DshPointerNative]::mouse_event($MOUSEEVENTF_LEFTUP, 0, 0, 0, [IntPtr]::Zero) }
      Exit-Modifiers
      $dispatched = $true
      $detail = "dragged from $X,$Y to $ToX,$ToY"
    }
    'scroll' {
      $notches = [Math]::Max(-50, [Math]::Min(50, $(if ($Wheel -eq 0) { -1 } else { $Wheel })))
      $flag = if ($Horizontal) { $MOUSEEVENTF_HWHEEL } else { $MOUSEEVENTF_WHEEL }
      if (-not $DryRun) {
        Enter-Modifiers
        $sign = if ($notches -lt 0) { -1 } else { 1 }
        for ($i = 0; $i -lt [Math]::Abs($notches); $i++) {
          [void][DshPointerNative]::mouse_event($flag, 0, 0, $sign * 120, [IntPtr]::Zero)
          Start-Sleep -Milliseconds ([Math]::Max(5, $ScrollStepMs))
        }
        Exit-Modifiers
      }
      $wheelUnits = $notches * 120
      $dispatched = $true
      $detail = "scrolled $notches notch(es) $(if ($Horizontal) { 'horizontal' } else { 'vertical' })"
    }
  }

  if ($Action -in @('click', 'double_click', 'right_click', 'middle_click')) {
    if ($HasPoint) {
      $moved = Move-Pointer $X $Y $Steps $DurationMs
      Start-Sleep -Milliseconds ([Math]::Max(0, $HoverMs))
    }
    Enter-Modifiers
    Invoke-Click $button $count
    Exit-Modifiers
    $dispatched = $true
    $detail = "$button button x$count"
  }
  Start-Sleep -Milliseconds 30
} catch {
  Exit-Modifiers
  $failure = [ordered]@{ ok = $false; action = $Action; error = $_.Exception.Message }
  Write-Output ($failure | ConvertTo-Json -Compress -Depth 4)
  try { [void][DshPointerNative]::timeEndPeriod(1) } catch { }
  exit 1
}

$sw.Stop()
$cursor = Get-Cursor
$fgAfter = Get-ForegroundInfo
$foregroundTitle = $fgAfter.title
$foregroundProcess = $fgAfter.process

$result = [ordered]@{
  ok = $true
  action = $Action
  blocked = $blocked
  reason = $reason
  waitedMs = $waitedMs
  moved = $moved
  dispatched = $dispatched
  detail = $detail
  dryRun = [bool]$DryRun
  wheelUnits = if ($Action -eq 'scroll') { $wheelUnits } else { 0 }
  fromX = $fromX
  fromY = $fromY
  cursorX = if ($cursor -ne $null) { $cursor.X } else { -1 }
  cursorY = if ($cursor -ne $null) { $cursor.Y } else { -1 }
  modifiers = ($modList -join ',')
  foregroundTitle = $foregroundTitle
  foregroundProcess = $foregroundProcess
  foregroundBeforeTitle = $fgBefore.title
  foregroundBeforeProcess = $fgBefore.process
  elapsedMs = $sw.ElapsedMilliseconds
}
try { [void][DshPointerNative]::timeEndPeriod(1) } catch { }
Write-Output ($result | ConvertTo-Json -Compress -Depth 4)

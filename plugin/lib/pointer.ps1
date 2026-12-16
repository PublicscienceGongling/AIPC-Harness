# Dispatch one pointer action in virtual-screen pixels and report the result as JSON.
#
# The caller owns the red-border lock notice; this script only moves/clicks.
# Every action is synchronous: it returns after the pointer settled, so a
# follow-up capture observes the state the action produced.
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
  [int]$Steps = 1,
  [int]$HoldMs = 0,
  [int]$Wheel = 0,
  [switch]$DryRun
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
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hwnd, StringBuilder text, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLengthW(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
}
'@

# Physical pixels only. Without this the process is DPI-virtualized and both
# GetCursorPos and SetCursorPos work in scaled logical pixels, so every click
# would land at the wrong place on a scaled display.
try {
  if (-not [DshPointerNative]::SetProcessDpiAwarenessContext([IntPtr]-4)) {
    [void][DshPointerNative]::SetProcessDPIAware()
  }
} catch { }

# Prefixed names only: PowerShell variable names are case-insensitive, so a bare
# $WHEEL here would overwrite the -Wheel parameter and every scroll would send
# 0x0800 (2048) notches upward instead of the requested amount.
$MOUSEEVENTF_LEFTDOWN = 0x0002; $MOUSEEVENTF_LEFTUP = 0x0004
$MOUSEEVENTF_RIGHTDOWN = 0x0008; $MOUSEEVENTF_RIGHTUP = 0x0010
$MOUSEEVENTF_MIDDLEDOWN = 0x0020; $MOUSEEVENTF_MIDDLEUP = 0x0040
$MOUSEEVENTF_WHEEL = 0x0800

$sw = [System.Diagnostics.Stopwatch]::StartNew()
$moved = $false
$dispatched = $false
$detail = ''

function Move-Pointer([int]$px, [int]$py, [int]$stepCount) {
  if ($DryRun) { return $true }
  if ($stepCount -le 1) { return [DshPointerNative]::SetCursorPos($px, $py) }
  $cur = New-Object DshPointerNative+POINT
  [void][DshPointerNative]::GetCursorPos([ref]$cur)
  $fromX = $cur.X; $fromY = $cur.Y
  for ($i = 1; $i -le $stepCount; $i++) {
    $t = $i / $stepCount
    $nx = [int][Math]::Round($fromX + ($px - $fromX) * $t)
    $ny = [int][Math]::Round($fromY + ($py - $fromY) * $t)
    if (-not [DshPointerNative]::SetCursorPos($nx, $ny)) { return $false }
    Start-Sleep -Milliseconds 8
  }
  return $true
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
    if ($HoldMs -gt 0) { Start-Sleep -Milliseconds $HoldMs } else { Start-Sleep -Milliseconds 16 }
    [void][DshPointerNative]::mouse_event($up, 0, 0, 0, [IntPtr]::Zero)
    if ($i -lt $count - 1) { Start-Sleep -Milliseconds 90 }
  }
}

try {
  switch ($Action) {
    'position' { $dispatched = $true }
    'move' {
      if (-not $HasPoint) { throw 'move requires x and y' }
      $moved = Move-Pointer $X $Y $Steps
      $dispatched = $true
      $detail = if ($moved) { "moved to $X,$Y" } else { "could not move the pointer to $X,$Y" }
    }
    'click' { $button = 'left'; $count = 1 }
    'double_click' { $button = 'left'; $count = 2 }
    'right_click' { $button = 'right'; $count = 1 }
    'middle_click' { $button = 'middle'; $count = 1 }
    'drag' {
      if (-not $HasPoint -or -not $HasTarget) { throw 'drag requires x, y, to_x and to_y' }
      $moved = Move-Pointer $X $Y 1
      if (-not $moved) { throw "could not move the pointer to $X,$Y" }
      Start-Sleep -Milliseconds 60
      if (-not $DryRun) { [void][DshPointerNative]::mouse_event($MOUSEEVENTF_LEFTDOWN, 0, 0, 0, [IntPtr]::Zero) }
      Start-Sleep -Milliseconds 40
      try {
        $moved = Move-Pointer $ToX $ToY ([Math]::Max(8, $Steps * 8))
        if ($HoldMs -gt 0) { Start-Sleep -Milliseconds $HoldMs }
      } finally {
        # Always release the button, even if the target move threw or failed.
        if (-not $DryRun) { [void][DshPointerNative]::mouse_event($MOUSEEVENTF_LEFTUP, 0, 0, 0, [IntPtr]::Zero) }
      }
      $dispatched = $true
      $detail = if ($moved) { "dragged from $X,$Y to $ToX,$ToY" } else { "drag started at $X,$Y but the pointer could not reach $ToX,$ToY" }
    }
    'scroll' {
      # One notch is 120 units; positive is away from the user (up).
      $notches = [Math]::Max(-50, [Math]::Min(50, $(if ($Wheel -eq 0) { -1 } else { $Wheel })))
      $wheelUnits = $notches * 120
      if (-not $DryRun) {
        [void][DshPointerNative]::mouse_event($MOUSEEVENTF_WHEEL, 0, 0, $wheelUnits, [IntPtr]::Zero)
      }
      $dispatched = $true
      $detail = "scrolled $notches notch(es)"
    }
  }

  if ($Action -in @('click', 'double_click', 'right_click', 'middle_click')) {
    if ($HasPoint) {
      $moved = Move-Pointer $X $Y $Steps
      if (-not $moved) { throw "could not move the pointer to $X,$Y" }
      Start-Sleep -Milliseconds 50
    }
    Invoke-Click $button $count
    $dispatched = $true
    $detail = "$button button x$count"
  }
} catch {
  $failure = [ordered]@{ ok = $false; action = $Action; error = $_.Exception.Message }
  Write-Output ($failure | ConvertTo-Json -Compress -Depth 4)
  exit 1
}

Start-Sleep -Milliseconds 40
$sw.Stop()
$cursor = New-Object DshPointerNative+POINT
$hasCursor = [DshPointerNative]::GetCursorPos([ref]$cursor)

$foregroundTitle = ''
$foregroundProcess = ''
try {
  $hwnd = [DshPointerNative]::GetForegroundWindow()
  if ($hwnd -ne [IntPtr]::Zero) {
    $len = [DshPointerNative]::GetWindowTextLengthW($hwnd)
    $sb = New-Object System.Text.StringBuilder([Math]::Max($len + 1, 2))
    [void][DshPointerNative]::GetWindowTextW($hwnd, $sb, $sb.Capacity)
    $foregroundTitle = $sb.ToString()
    $procId = [uint32]0
    [void][DshPointerNative]::GetWindowThreadProcessId($hwnd, [ref]$procId)
    try { $foregroundProcess = (Get-Process -Id $procId -ErrorAction Stop).ProcessName + '.exe' } catch { }
  }
} catch { }

$result = [ordered]@{
  ok = $true
  action = $Action
  moved = $moved
  dispatched = $dispatched
  detail = $detail
  dryRun = [bool]$DryRun
  wheelUnits = if ($Action -eq 'scroll') { $wheelUnits } else { 0 }
  cursorX = if ($hasCursor) { $cursor.X } else { -1 }
  cursorY = if ($hasCursor) { $cursor.Y } else { -1 }
  foregroundTitle = $foregroundTitle
  foregroundProcess = $foregroundProcess
  elapsedMs = $sw.ElapsedMilliseconds
}
Write-Output ($result | ConvertTo-Json -Compress -Depth 4)

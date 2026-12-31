# Window enumeration and focus helpers (virtual-screen physical pixels).
# Actions: list | foreground | find | focus | point
param(
  [Parameter(Mandatory = $true)][ValidateSet('list', 'foreground', 'find', 'focus', 'point')][string]$Action,
  [string]$Title = '',
  [int]$ProcessId = 0,
  [long]$Hwnd = 0,
  [string]$Process = '',
  [switch]$IncludeMinimized,
  [int]$Max = 60,
  [int]$X = 0,
  [int]$Y = 0,
  [int]$TimeoutMs = 500
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class DshWinNative {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLengthW(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, StringBuilder text, int max);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int command);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT point);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
}
'@

try {
  if (-not [DshWinNative]::SetProcessDpiAwarenessContext([IntPtr]-4)) { [void][DshWinNative]::SetProcessDPIAware() }
} catch { }

$script:procCache = @{}
function Get-ProcessName([uint32]$processId) {
  if ($script:procCache.ContainsKey([int]$processId)) { return $script:procCache[[int]$processId] }
  $name = ''
  try { $name = (Get-Process -Id $processId -ErrorAction Stop).ProcessName + '.exe' } catch { $name = '' }
  $script:procCache[[int]$processId] = $name
  return $name
}

function Get-WindowInfo([IntPtr]$h) {
  if ($h -eq [IntPtr]::Zero) { return $null }
  $length = [DshWinNative]::GetWindowTextLengthW($h)
  $sb = New-Object System.Text.StringBuilder([Math]::Max($length + 1, 2))
  [void][DshWinNative]::GetWindowTextW($h, $sb, $sb.Capacity)
  $title = $sb.ToString()
  $procId = [uint32]0
  [void][DshWinNative]::GetWindowThreadProcessId($h, [ref]$procId)
  $rect = New-Object DshWinNative+RECT
  [void][DshWinNative]::GetWindowRect($h, [ref]$rect)
  $cls = New-Object System.Text.StringBuilder 128
  [void][DshWinNative]::GetClassNameW($h, $cls, $cls.Capacity)
  return [ordered]@{
    hwnd = [long]$h.ToInt64()
    title = $title
    process = Get-ProcessName $procId
    pid = [int]$procId
    className = $cls.ToString()
    x = $rect.Left
    y = $rect.Top
    width = [Math]::Max(0, $rect.Right - $rect.Left)
    height = [Math]::Max(0, $rect.Bottom - $rect.Top)
    minimized = [DshWinNative]::IsIconic($h)
    foreground = ($h -eq [DshWinNative]::GetForegroundWindow())
  }
}

function Get-Windows {
  $list = New-Object System.Collections.Generic.List[object]
  $cb = [DshWinNative+EnumWindowsProc]{
    param([IntPtr]$h, [IntPtr]$l)
    try {
      if (-not [DshWinNative]::IsWindowVisible($h)) { return $true }
      $len = [DshWinNative]::GetWindowTextLengthW($h)
      if ($len -le 0) { return $true }
      $info = Get-WindowInfo $h
      if ($info -ne $null -and $info.width -gt 0 -and $info.height -gt 0) { $list.Add($info) }
    } catch { }
    return $true
  }
  [void][DshWinNative]::EnumWindows($cb, [IntPtr]::Zero)
  return $list
}

function Test-Match($w) {
  if ($Hwnd -gt 0 -and [long]$w.hwnd -ne $Hwnd) { return $false }
  if ($ProcessId -gt 0 -and [int]$w.pid -ne $ProcessId) { return $false }
  if ($Process -ne '' -and $w.process.ToLowerInvariant() -ne $Process.ToLowerInvariant()) { return $false }
  if ($Title -ne '' -and ($w.title -notlike "*$Title*")) { return $false }
  return $true
}

function Enter-Foreground([IntPtr]$h, [int]$timeout) {
  if ([DshWinNative]::IsIconic($h)) { [void][DshWinNative]::ShowWindow($h, 9) } else { [void][DshWinNative]::ShowWindow($h, 5) }
  $fg = [DshWinNative]::GetForegroundWindow()
  $fgPid = [uint32]0
  $fgThread = [DshWinNative]::GetWindowThreadProcessId($fg, [ref]$fgPid)
  $cur = [DshWinNative]::GetCurrentThreadId()
  $attached = $false
  try { $attached = [DshWinNative]::AttachThreadInput($cur, $fgThread, $true) } catch { $attached = $false }
  try {
    [void][DshWinNative]::BringWindowToTop($h)
    [void][DshWinNative]::SetWindowPos($h, [IntPtr](-1), 0, 0, 0, 0, 0x0001 -bor 0x0002)
    [void][DshWinNative]::SetForegroundWindow($h)
  } finally {
    if ($attached) { try { [void][DshWinNative]::AttachThreadInput($cur, $fgThread, $false) } catch { } }
  }
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt $timeout) {
    $now = [DshWinNative]::GetForegroundWindow()
    if ($now -eq $h) { return $true }
    if ([DshWinNative]::GetAncestor($now, 2) -eq $h) { return $true }
    Start-Sleep -Milliseconds 25
  }
  return $false
}

try {
  switch ($Action) {
    'list' {
      $all = Get-Windows
      $filtered = @()
      foreach ($w in $all) {
        if (-not $IncludeMinimized -and $w.minimized) { continue }
        if (-not (Test-Match $w)) { continue }
        $filtered += $w
        if ($filtered.Count -ge $Max) { break }
      }
      $fg = Get-WindowInfo ([DshWinNative]::GetForegroundWindow())
      $result = [ordered]@{ ok = $true; windows = $filtered; foreground = $fg; total = $all.Count }
    }
    'foreground' {
      $fg = Get-WindowInfo ([DshWinNative]::GetForegroundWindow())
      $result = [ordered]@{ ok = $true; window = $fg }
    }
    'find' {
      $all = Get-Windows
      $found = $null
      foreach ($w in $all) { if (Test-Match $w) { $found = $w; break } }
      if ($found -eq $null) {
        $result = [ordered]@{ ok = $true; found = $false; error = 'no matching window' }
      } else {
        $result = [ordered]@{ ok = $true; found = $true; window = $found }
      }
    }
    'focus' {
      $all = Get-Windows
      $found = $null
      if ($Hwnd -gt 0) {
        $h = [IntPtr]$Hwnd
        if ([DshWinNative]::IsWindow($h)) { $found = Get-WindowInfo $h }
      }
      if ($found -eq $null) {
        foreach ($w in $all) { if (Test-Match $w) { $found = $w; break } }
      }
      if ($found -eq $null) {
        $result = [ordered]@{ ok = $true; focused = $false; error = 'no matching window' }
      } else {
        $h = [IntPtr][long]$found.hwnd
        $focused = Enter-Foreground $h $TimeoutMs
        $fg = Get-WindowInfo ([DshWinNative]::GetForegroundWindow())
        $result = [ordered]@{
          ok = $true; focused = $focused; window = $found; foreground = $fg
          error = $(if ($focused) { $null } else { 'Windows did not let this process take the foreground; the user may need to click the window' })
        }
      }
    }
    'point' {
      $pt = New-Object DshWinNative+POINT
      $pt.X = $X; $pt.Y = $Y
      $h = [DshWinNative]::WindowFromPoint($pt)
      if ($h -ne [IntPtr]::Zero) { $h = [DshWinNative]::GetAncestor($h, 2) }
      $info = if ($h -ne [IntPtr]::Zero) { Get-WindowInfo $h } else { $null }
      $result = [ordered]@{ ok = $true; window = $info }
    }
  }
} catch {
  $result = [ordered]@{ ok = $false; error = $_.Exception.Message }
}
Write-Output ($result | ConvertTo-Json -Compress -Depth 6)

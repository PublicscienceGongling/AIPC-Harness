# Capture the desktop (or one monitor) to a PNG and report geometry as JSON.
#
# Everything is expressed in *virtual-screen physical pixels*, the same space
# SetCursorPos() and SendInput() use, so a pixel measured on the returned image
# maps to a pointer coordinate by adding the reported origin.
param(
  [Parameter(Mandatory = $true)][string]$OutDir,
  [ValidateSet('all', 'primary', 'monitor')][string]$Mode = 'all',
  [int]$MonitorIndex = 0,
  [int]$SettleMs = 40,
  [switch]$DrawCursor,
  [switch]$NoFile
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class DshScreenNative {
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hwnd, StringBuilder text, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLengthW(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT point);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
}
'@

# Per-monitor v2 awareness keeps reported bounds and captured pixels identical.
$dpiMode = 'unset'
try {
  if ([DshScreenNative]::SetProcessDpiAwarenessContext([IntPtr]-4)) { $dpiMode = 'per-monitor-v2' }
  elseif ([DshScreenNative]::SetProcessDPIAware()) { $dpiMode = 'system' }
} catch { }

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

if ($SettleMs -gt 0) { Start-Sleep -Milliseconds $SettleMs }

$screens = [System.Windows.Forms.Screen]::AllScreens
$primary = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bounds = switch ($Mode) {
  'primary' { $primary }
  'monitor' {
    if ($MonitorIndex -lt 0 -or $MonitorIndex -ge $screens.Count) {
      throw "monitor index $MonitorIndex is out of range (0..$($screens.Count - 1))"
    }
    $screens[$MonitorIndex].Bounds
  }
  default { [System.Windows.Forms.SystemInformation]::VirtualScreen }
}

$capturedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$bitmap = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
try {
  $graphics.CopyFromScreen($bounds.X, $bounds.Y, 0, 0, $bitmap.Size, [System.Drawing.CopyPixelOperation]::SourceCopy)
} finally {
  $graphics.Dispose()
}

$cursor = New-Object DshScreenNative+POINT
$hasCursor = [DshScreenNative]::GetCursorPos([ref]$cursor)
$cursorX = if ($hasCursor) { $cursor.X } else { 0 }
$cursorY = if ($hasCursor) { $cursor.Y } else { 0 }

if ($DrawCursor -and $hasCursor) {
  $rx = $cursorX - $bounds.X
  $ry = $cursorY - $bounds.Y
  if ($rx -ge 0 -and $ry -ge 0 -and $rx -lt $bounds.Width -and $ry -lt $bounds.Height) {
    $g = [System.Drawing.Graphics]::FromImage($bitmap)
    try {
      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
      $outline = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(210, 0, 0, 0), 4)
      $core = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 255, 255, 255), 2)
      $arm = 16
      foreach ($pen in @($outline, $core)) {
        $g.DrawLine($pen, $rx - $arm, $ry, $rx + $arm, $ry)
        $g.DrawLine($pen, $rx, $ry - $arm, $rx, $ry + $arm)
      }
      $outline.Dispose(); $core.Dispose()
      $ring = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 255, 40, 40), 2)
      $g.DrawEllipse($ring, $rx - 7, $ry - 7, 14, 14)
      $ring.Dispose()
    } finally { $g.Dispose() }
  }
}

$path = $null
if (-not $NoFile) {
  if (-not (Test-Path -LiteralPath $OutDir)) { New-Item -ItemType Directory -Path $OutDir -Force | Out-Null }
  $path = Join-Path $OutDir ("screen-{0}-{1}.png" -f $capturedAt, [Guid]::NewGuid().ToString('N').Substring(0, 8))
  $bitmap.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
}
$bitmap.Dispose()

$foreground = [ordered]@{ available = $false; title = ''; process = ''; x = 0; y = 0; width = 0; height = 0 }
try {
  $hwnd = [DshScreenNative]::GetForegroundWindow()
  if ($hwnd -ne [IntPtr]::Zero) {
    $length = [DshScreenNative]::GetWindowTextLengthW($hwnd)
    $sb = New-Object System.Text.StringBuilder([Math]::Max($length + 1, 2))
    [void][DshScreenNative]::GetWindowTextW($hwnd, $sb, $sb.Capacity)
    $procId = [uint32]0
    [void][DshScreenNative]::GetWindowThreadProcessId($hwnd, [ref]$procId)
    $processName = ''
    try { $processName = (Get-Process -Id $procId -ErrorAction Stop).ProcessName + '.exe' } catch { }
    $rect = New-Object DshScreenNative+RECT
    [void][DshScreenNative]::GetWindowRect($hwnd, [ref]$rect)
    $foreground = [ordered]@{
      available = $true
      title = $sb.ToString()
      process = $processName
      x = $rect.Left
      y = $rect.Top
      width = [Math]::Max(0, $rect.Right - $rect.Left)
      height = [Math]::Max(0, $rect.Bottom - $rect.Top)
    }
  }
} catch { }

$monitors = @()
for ($i = 0; $i -lt $screens.Count; $i++) {
  $s = $screens[$i]
  $monitors += [ordered]@{
    index = $i
    name = $s.DeviceName
    primary = ($s.Primary)
    x = $s.Bounds.X
    y = $s.Bounds.Y
    width = $s.Bounds.Width
    height = $s.Bounds.Height
  }
}

$result = [ordered]@{
  ok = $true
  path = $path
  mode = $Mode
  dpi = $dpiMode
  width = $bounds.Width
  height = $bounds.Height
  originX = $bounds.X
  originY = $bounds.Y
  capturedAt = $capturedAt
  cursorX = $cursorX
  cursorY = $cursorY
  monitors = $monitors
  foreground = $foreground
}
Write-Output ($result | ConvertTo-Json -Compress -Depth 6)

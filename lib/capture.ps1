# Capture the desktop (or a monitor / region) to a PNG and report geometry as JSON.
#
# All geometry is virtual-screen physical pixels. The image written may be
# downscaled to MaxEdge; the result reports multiplyBy so image pixels map back:
#   physicalX = originX + imageX * multiplyBy
param(
  [Parameter(Mandatory = $true)][string]$OutDir,
  [ValidateSet('all', 'primary', 'monitor')][string]$Mode = 'all',
  [int]$MonitorIndex = 0,
  [int]$SettleMs = 40,
  [switch]$DrawCursor,
  [switch]$NoFile,
  [int]$CropX = 0,
  [int]$CropY = 0,
  [int]$CropW = 0,
  [int]$CropH = 0,
  [int]$MaxEdge = 1600,
  [switch]$Grid,
  [string]$AnnotateJson = '',
  [string]$RawPath = '',
  [string]$CompareBase = '',
  [int]$DiffStep = 4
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

$dpiMode = 'unset'
try {
  if ([DshScreenNative]::SetProcessDpiAwarenessContext([IntPtr]-4)) { $dpiMode = 'per-monitor-v2' }
  elseif ([DshScreenNative]::SetProcessDPIAware()) { $dpiMode = 'system' }
} catch { }

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

public static class DshImageDiff {
    public static double Ratio(string basePath, Bitmap current, int step) {
        try {
            using (Bitmap baseBmp = new Bitmap(basePath)) {
                if (baseBmp.Width != current.Width || baseBmp.Height != current.Height) return 1.0;
                Rectangle rect = new Rectangle(0, 0, current.Width, current.Height);
                BitmapData d1 = current.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
                BitmapData d2 = baseBmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
                try {
                    int w = current.Width, h = current.Height;
                    byte[] a = new byte[d1.Stride * h];
                    byte[] b = new byte[d2.Stride * h];
                    Marshal.Copy(d1.Scan0, a, 0, a.Length);
                    Marshal.Copy(d2.Scan0, b, 0, b.Length);
                    long total = 0, diff = 0;
                    int st = step < 1 ? 1 : step;
                    for (int y = 0; y < h; y += st) {
                        int row = y * d1.Stride;
                        for (int x = 0; x < w; x += st) {
                            int o = row + x * 4;
                            total++;
                            if (a[o] != b[o] || a[o + 1] != b[o + 1] || a[o + 2] != b[o + 2]) diff++;
                        }
                    }
                    return total == 0 ? 0.0 : (double)diff / (double)total;
                } finally {
                    current.UnlockBits(d1);
                    baseBmp.UnlockBits(d2);
                }
            }
        } catch { return -1.0; }
    }
}
'@

if ($SettleMs -gt 0) { Start-Sleep -Milliseconds $SettleMs }

$screens = [System.Windows.Forms.Screen]::AllScreens
$primary = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
if ($CropW -gt 0 -and $CropH -gt 0) {
  $bounds = New-Object System.Drawing.Rectangle($CropX, $CropY, $CropW, $CropH)
} else {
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

$diffRatio = $null
if ($CompareBase -ne '' -and (Test-Path -LiteralPath $CompareBase)) {
  $diffRatio = [Math]::Round([DshImageDiff]::Ratio($CompareBase, $bitmap, $DiffStep), 6)
}

$rawPathSaved = $false
if ($RawPath -ne '') {
  try {
    $rawDir = Split-Path -Parent $RawPath
    if ($rawDir -and -not (Test-Path -LiteralPath $rawDir)) { New-Item -ItemType Directory -Path $rawDir -Force | Out-Null }
    $bitmap.Save($RawPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $rawPathSaved = $true
  } catch { $rawPathSaved = $false }
}

$outW = $bitmap.Width
$outH = $bitmap.Height
if ($MaxEdge -gt 0 -and ($outW -gt $MaxEdge -or $outH -gt $MaxEdge)) {
  $ratio = [Math]::Min($MaxEdge / [double]$outW, $MaxEdge / [double]$outH)
  $newW = [Math]::Max(1, [int][Math]::Round($outW * $ratio))
  $newH = [Math]::Max(1, [int][Math]::Round($outH * $ratio))
  $scaled = New-Object System.Drawing.Bitmap($newW, $newH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $sg = [System.Drawing.Graphics]::FromImage($scaled)
  try {
    $sg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $sg.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $sg.DrawImage($bitmap, 0, 0, $newW, $newH)
  } finally { $sg.Dispose() }
  $bitmap.Dispose()
  $bitmap = $scaled
  $outW = $newW
  $outH = $newH
}
$multX = [Math]::Round($bounds.Width / [double]$outW, 6)
$multY = [Math]::Round($bounds.Height / [double]$outH, 6)

$annotatedCount = 0
$g = [System.Drawing.Graphics]::FromImage($bitmap)
try {
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $sx = $outW / [double]$bounds.Width
  $sy = $outH / [double]$bounds.Height

  if ($DrawCursor -and $hasCursor) {
    $rx = ($cursorX - $bounds.X) * $sx
    $ry = ($cursorY - $bounds.Y) * $sy
    if ($rx -ge 0 -and $ry -ge 0 -and $rx -lt $outW -and $ry -lt $outH) {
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
    }
  }

  if ($Grid) {
    $gridPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(150, 0, 200, 255), 1)
    $font = New-Object System.Drawing.Font('Segoe UI', 10, [System.Drawing.FontStyle]::Bold)
    $bg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(170, 0, 0, 0))
    $fg = [System.Drawing.Brushes]::White
    try {
      for ($i = 1; $i -lt 10; $i++) {
        $px = [int][Math]::Round($outW * $i / 10.0)
        $py = [int][Math]::Round($outH * $i / 10.0)
        $g.DrawLine($gridPen, $px, 0, $px, $outH)
        $g.DrawLine($gridPen, 0, $py, $outW, $py)
        $label = [string]($i * 100)
        $g.FillRectangle($bg, $px + 2, 2, 34, 16)
        $g.DrawString($label, $font, $fg, $px + 3, 1)
        $g.FillRectangle($bg, 2, $py + 2, 34, 16)
        $g.DrawString($label, $font, $fg, 3, $py + 1)
      }
    } finally { $gridPen.Dispose(); $font.Dispose(); $bg.Dispose() }
  }

  if ($AnnotateJson -ne '' -and (Test-Path -LiteralPath $AnnotateJson)) {
    $items = Get-Content -LiteralPath $AnnotateJson -Raw -Encoding UTF8 | ConvertFrom-Json
    $boxPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(230, 255, 196, 0), 2)
    $font = New-Object System.Drawing.Font('Segoe UI', 11, [System.Drawing.FontStyle]::Bold)
    $bg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(235, 255, 196, 0))
    $fg = [System.Drawing.Brushes]::Black
    try {
      foreach ($it in $items) {
        $bx = ([double]$it.x - $bounds.X) * $sx
        $by = ([double]$it.y - $bounds.Y) * $sy
        $bw = [double]$it.width * $sx
        $bh = [double]$it.height * $sy
        if ($bw -lt 2 -or $bh -lt 2) { continue }
        $g.DrawRectangle($boxPen, [float]$bx, [float]$by, [float]$bw, [float]$bh)
        $text = [string]$it.label
        $sz = $g.MeasureString($text, $font)
        $lx = [float][Math]::Max(0, $bx)
        $ly = [float][Math]::Max(0, $by - 18)
        $g.FillRectangle($bg, $lx, $ly, [float]($sz.Width + 4), 18)
        $g.DrawString($text, $font, $fg, $lx + 1, $ly - 1)
        $annotatedCount++
      }
    } finally { $boxPen.Dispose(); $font.Dispose(); $bg.Dispose() }
  }
} finally { $g.Dispose() }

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
  imageWidth = $outW
  imageHeight = $outH
  multiplyBy = $multX
  multiplyByY = $multY
  originX = $bounds.X
  originY = $bounds.Y
  capturedAt = $capturedAt
  cursorX = $cursorX
  cursorY = $cursorY
  cursorDrawn = [bool]$DrawCursor
  grid = [bool]$Grid
  annotated = $annotatedCount
  rawDiffRatio = $diffRatio
  rawSaved = $rawPathSaved
  monitors = $monitors
  foreground = $foreground
}
Write-Output ($result | ConvertTo-Json -Compress -Depth 6)

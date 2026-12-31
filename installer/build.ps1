# Build dist\setup.exe: embeds every dsh-screen-control file as a resource and
# compiles the single-file installer with the .NET Framework C# compiler.
# Keep this file ASCII-only: Windows PowerShell 5.1 reads BOM-less scripts in the
# ANSI code page, and non-ASCII text would break string literals.
$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here
$plugin = Join-Path $root 'plugin'
$dist = Join-Path $root 'dist'
$build = Join-Path $here '.build'

$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
if (-not (Test-Path $csc)) { throw 'csc.exe (.NET Framework 4) not found' }

# Must match Payload.Files in Installer.cs, in the same order.
$files = @(
  'package.json',
  'cordis.patch.yml',
  'index.js',
  'icon.svg',
  'README.md',
  'lib\capture.ps1',
  'lib\pointer.ps1',
  'lib\keyboard.ps1',
  'lib\overlay.ps1',
  'locale\en.json',
  'locale\zh.json',
  'docs\DETAIL.md',
  'docs\DETAIL.zh.md',
  'docs\preview.svg',
  'lib\windows.ps1',
  'lib\ui.ps1',
  'lib\confirm.ps1',
  'ui-routes.js',
  'lib\client.js'
)

foreach ($relative in $files) {
  if (-not (Test-Path (Join-Path $plugin $relative))) { throw "missing plugin file: $relative" }
}

New-Item -ItemType Directory -Path $build -Force | Out-Null
New-Item -ItemType Directory -Path $dist -Force | Out-Null

# --- Icon: dark rounded tile, red lock frame, white pointer -------------------
Add-Type -AssemblyName System.Drawing
$size = 256
$bitmap = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bitmap)
try {
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)

  $bg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 15, 23, 42))
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $r = 52
  $path.AddArc(8, 8, $r, $r, 180, 90)
  $path.AddArc($size - 8 - $r, 8, $r, $r, 270, 90)
  $path.AddArc($size - 8 - $r, $size - 8 - $r, $r, $r, 0, 90)
  $path.AddArc(8, $size - 8 - $r, $r, $r, 90, 90)
  $path.CloseFigure()
  $g.FillPath($bg, $path)

  $red = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 244, 63, 94), 14)
  $red.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
  $g.DrawRectangle($red, 52, 56, 152, 104)

  $stand = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 51, 65, 85))
  $g.FillRectangle($stand, 112, 172, 32, 16)
  $g.FillRectangle($stand, 84, 188, 88, 12)

  $cursor = New-Object System.Drawing.Drawing2D.GraphicsPath
  $cursor.AddPolygon([System.Drawing.PointF[]]@(
    (New-Object System.Drawing.PointF(96, 76)),
    (New-Object System.Drawing.PointF(96, 140)),
    (New-Object System.Drawing.PointF(114, 124)),
    (New-Object System.Drawing.PointF(126, 152)),
    (New-Object System.Drawing.PointF(142, 144)),
    (New-Object System.Drawing.PointF(130, 116)),
    (New-Object System.Drawing.PointF(150, 116))
  ))
  $g.FillPath([System.Drawing.Brushes]::White, $cursor)
  $g.DrawPath((New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 15, 23, 42), 4)), $cursor)
} finally {
  $g.Dispose()
}

$pngPath = Join-Path $build 'icon.png'
$bitmap.Save($pngPath, [System.Drawing.Imaging.ImageFormat]::Png)
$bitmap.Dispose()

# ICO with one 256x256 PNG record (Vista and later accept PNG-compressed entries).
$png = [System.IO.File]::ReadAllBytes($pngPath)
$stream = New-Object System.IO.MemoryStream
$writer = New-Object System.IO.BinaryWriter($stream)
$writer.Write([uint16]0)      # reserved
$writer.Write([uint16]1)      # type: icon
$writer.Write([uint16]1)      # count
$writer.Write([byte]0)        # width 256
$writer.Write([byte]0)        # height 256
$writer.Write([byte]0)        # palette
$writer.Write([byte]0)        # reserved
$writer.Write([uint16]1)      # planes
$writer.Write([uint16]32)     # bits per pixel
$writer.Write([uint32]$png.Length)
$writer.Write([uint32]22)     # pixel data offset
$writer.Write($png)
$writer.Flush()
$icoPath = Join-Path $build 'setup.ico'
[System.IO.File]::WriteAllBytes($icoPath, $stream.ToArray())
$writer.Dispose(); $stream.Dispose()

# --- Compile -----------------------------------------------------------------
$arguments = New-Object System.Collections.Generic.List[string]
$arguments.AddRange([string[]]@(
  '/nologo', '/target:winexe', '/platform:anycpu', '/optimize+', '/debug-', '/codepage:65001',
  "/out:`"$(Join-Path $dist 'setup.exe')`"",
  "/win32icon:`"$icoPath`"",
  "/win32manifest:`"$(Join-Path $here 'app.manifest')`"",
  '/r:System.dll', '/r:System.Core.dll', '/r:System.Drawing.dll', '/r:System.Windows.Forms.dll'
))
for ($index = 0; $index -lt $files.Count; $index++) {
  $source = Join-Path $plugin $files[$index]
  $name = 'p{0:D2}' -f $index
  $arguments.Add("/resource:`"$source`",$name")
}
$arguments.Add("`"$(Join-Path $here 'Installer.cs')`"")

$log = Join-Path $build 'csc.log'
$process = Start-Process -FilePath $csc -ArgumentList $arguments -NoNewWindow -Wait -PassThru `
  -RedirectStandardOutput $log -RedirectStandardError "$log.err"
Get-Content "$log", "$log.err" -ErrorAction SilentlyContinue | Where-Object { $_.Trim() -ne '' } | ForEach-Object { Write-Output $_ }
if ($process.ExitCode -ne 0) { throw "build failed (csc exit $($process.ExitCode))" }

$exe = Get-Item (Join-Path $dist 'setup.exe')
Write-Output ("OK  {0}  {1:N0} bytes  {2}" -f $exe.FullName, $exe.Length, $exe.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss'))

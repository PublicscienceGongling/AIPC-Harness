# Conservative-mode confirmation dialog (does NOT take keyboard focus).
# Returns {ok, allowed, reason, elapsedMs}. No answer before TimeoutMs means denied.
param(
  [string]$Label = '精确屏幕控制想要控制鼠标 / 键盘',
  [int]$TimeoutMs = 10000
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public class DshConfirmForm : Form {
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
        get {
            CreateParams cp = base.CreateParams;
            cp.ExStyle |= 0x08000000 | 0x00000080; // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
            return cp;
        }
    }
}
'@

$sw = [System.Diagnostics.Stopwatch]::StartNew()
$result = 'timeout'
$form = New-Object DshConfirmForm
$form.Text = '精确屏幕控制 · 操控确认'
$form.TopMost = $true
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedDialog
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.ShowInTaskbar = $false
$form.ClientSize = New-Object System.Drawing.Size(480, 156)

$lbl = New-Object System.Windows.Forms.Label
$lbl.Text = $Label
$lbl.SetBounds(16, 16, 448, 48)
$form.Controls.Add($lbl)

$countdown = New-Object System.Windows.Forms.Label
$countdown.SetBounds(16, 68, 448, 22)
$form.Controls.Add($countdown)

$allow = New-Object System.Windows.Forms.Button
$allow.Text = '允许'
$allow.SetBounds(260, 106, 96, 34)
$allow.BackColor = [System.Drawing.Color]::FromArgb(46, 139, 87)
$allow.ForeColor = [System.Drawing.Color]::White
$allow.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
$form.Controls.Add($allow)

$deny = New-Object System.Windows.Forms.Button
$deny.Text = '拒绝'
$deny.SetBounds(368, 106, 96, 34)
$form.Controls.Add($deny)

$allow.Add_Click({ $script:result = 'allowed'; $form.Close() })
$deny.Add_Click({ $script:result = 'denied'; $form.Close() })

$form.Show()
while ($form.Visible -and $sw.ElapsedMilliseconds -lt $TimeoutMs) {
  [System.Windows.Forms.Application]::DoEvents()
  $left = [Math]::Max(0, [int][Math]::Ceiling(($TimeoutMs - $sw.ElapsedMilliseconds) / 1000.0))
  $countdown.Text = "将在 $left 秒后自动拒绝"
  Start-Sleep -Milliseconds 25
}
if ($form.Visible) { $form.Close() }
$form.Dispose()

$out = [ordered]@{
  ok = $true
  allowed = ($script:result -eq 'allowed')
  reason = $script:result
  elapsedMs = $sw.ElapsedMilliseconds
}
Write-Output ($out | ConvertTo-Json -Compress)

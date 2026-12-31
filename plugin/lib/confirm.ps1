# Conservative-mode confirmation dialog: returns {ok, allowed, reason, elapsedMs}.
# The dialog is shown topmost for TimeoutMs; no answer means denied.
param(
  [string]$Label = 'AIPC Harness wants to control mouse / keyboard',
  [int]$TimeoutMs = 10000
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$sw = [System.Diagnostics.Stopwatch]::StartNew()
$result = 'timeout'
$form = New-Object System.Windows.Forms.Form
$form.Text = 'AIPC Harness confirmation'
$form.TopMost = $true
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedDialog
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.ClientSize = New-Object System.Drawing.Size(460, 150)

$lbl = New-Object System.Windows.Forms.Label
$lbl.Text = $Label
$lbl.SetBounds(16, 16, 428, 46)
$lbl.AutoSize = $false
$form.Controls.Add($lbl)

$countdown = New-Object System.Windows.Forms.Label
$countdown.SetBounds(16, 64, 428, 22)
$form.Controls.Add($countdown)

$allow = New-Object System.Windows.Forms.Button
$allow.Text = 'Allow'
$allow.SetBounds(250, 100, 90, 32)
$allow.BackColor = [System.Drawing.Color]::FromArgb(46, 139, 87)
$allow.ForeColor = [System.Drawing.Color]::White
$allow.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
$form.Controls.Add($allow)

$deny = New-Object System.Windows.Forms.Button
$deny.Text = 'Deny'
$deny.SetBounds(350, 100, 90, 32)
$form.Controls.Add($deny)

$allow.Add_Click({ $script:result = 'allowed'; $form.Close() })
$deny.Add_Click({ $script:result = 'denied'; $form.Close() })

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 100
$timer.Add_Tick({
  $left = [Math]::Max(0, [int](($TimeoutMs - $sw.ElapsedMilliseconds) / 1000))
  $countdown.Text = "Auto-deny in $left s"
  if ($sw.ElapsedMilliseconds -ge $TimeoutMs) { $timer.Stop(); $form.Close() }
})
$form.Add_Shown({ $timer.Start(); $form.Activate() })
[void]$form.ShowDialog()
$timer.Stop()

$out = [ordered]@{
  ok = $true
  allowed = ($script:result -eq 'allowed')
  reason = $script:result
  elapsedMs = $sw.ElapsedMilliseconds
}
Write-Output ($out | ConvertTo-Json -Compress)

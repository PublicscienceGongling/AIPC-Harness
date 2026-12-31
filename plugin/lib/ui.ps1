# Read interactive elements from Windows UI Automation and return them as JSON.
param(
  [ValidateSet('foreground', 'all')][string]$Scope = 'foreground',
  [int]$Max = 120,
  [int]$TimeoutMs = 900
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class DshUiaNative {
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLengthW(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int max);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
}
'@

try {
  if (-not [DshUiaNative]::SetProcessDpiAwarenessContext([IntPtr]-4)) { [void][DshUiaNative]::SetProcessDPIAware() }
} catch { }

function Get-HwndInfo([IntPtr]$h) {
  if ($h -eq [IntPtr]::Zero) { return @{ hwnd = 0; title = ''; pid = 0; process = '' } }
  $len = [DshUiaNative]::GetWindowTextLengthW($h)
  $sb = New-Object System.Text.StringBuilder([Math]::Max($len + 1, 2))
  [void][DshUiaNative]::GetWindowTextW($h, $sb, $sb.Capacity)
  $procId = [uint32]0
  [void][DshUiaNative]::GetWindowThreadProcessId($h, [ref]$procId)
  $name = ''
  try { $name = (Get-Process -Id $procId -ErrorAction Stop).ProcessName + '.exe' } catch { }
  return @{ hwnd = [long]$h.ToInt64(); title = $sb.ToString(); pid = [int]$procId; process = $name }
}

try {
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $interactiveTypes = @('Button', 'Edit', 'ComboBox', 'CheckBox', 'RadioButton', 'MenuItem', 'Hyperlink', 'ListItem', 'TabItem', 'Slider', 'TreeItem', 'Spinner', 'SplitButton', 'DataItem', 'Text', 'Document', 'ListItem')
  $namedNonInteractive = @('Text', 'Document', 'Group', 'Pane', 'ListItem')
  $elements = New-Object System.Collections.Generic.List[object]
  $visited = 0
  $truncated = $false
  $maxVisited = 4000

  function Add-Element($el, $windowTitle, $depth) {
    if ($elements.Count -ge $Max) { $script:truncated = $true; return }
    $script:visited++
    try {
      $rect = $el.Current.BoundingRectangle
      if ([double]::IsInfinity($rect.Width) -or [double]::IsNaN($rect.Width)) { return }
      if ($rect.Width -lt 1 -or $rect.Height -lt 1) { return }
      $type = ($el.Current.ControlType.ProgrammaticName -replace '^ControlType\.', '')
      $name = ''
      try { $name = [string]$el.Current.Name } catch { $name = '' }
      if ($type -eq 'Edit' -or $type -eq 'ComboBox' -or $type -eq 'Document') {
        try {
          $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
          if ($vp -ne $null) {
            $val = [string]$vp.Current.Value
            if ($val -ne '' -and $name -eq '') { $name = $val }
          }
        } catch { }
      }
      $name = ($name -replace '\s+', ' ').Trim()
      if ($name.Length -gt 120) { $name = $name.Substring(0, 120) }
      $interactive = $interactiveTypes -contains $type
      if (-not $interactive -and $name -eq '') { return }
      if (-not $interactive -and ($namedNonInteractive -notcontains $type)) { return }
      if ([string]$el.Current.IsOffscreen -eq 'True') { return }
      $enabled = $true
      try { $enabled = [bool]$el.Current.IsEnabled } catch { $enabled = $true }
      $id = $elements.Count + 1
      $elements.Add([ordered]@{
        id = $id
        name = $name
        type = $type
        x = [int][Math]::Round($rect.X)
        y = [int][Math]::Round($rect.Y)
        width = [int][Math]::Round($rect.Width)
        height = [int][Math]::Round($rect.Height)
        enabled = $enabled
        interactive = $interactive
        window = [string]$windowTitle
      })
    } catch { }
  }

  function Walk($start, $windowTitle) {
    $stack = New-Object System.Collections.Generic.Stack[object]
    $stack.Push(@{ el = $start; depth = 0 })
    while ($stack.Count -gt 0) {
      if ($sw.ElapsedMilliseconds -ge $TimeoutMs) { $script:truncated = $true; return }
      if ($elements.Count -ge $Max) { $script:truncated = $true; return }
      if ($script:visited -ge $maxVisited) { $script:truncated = $true; return }
      $item = $stack.Pop()
      $el = $item.el
      $depth = $item.depth
      Add-Element $el $windowTitle $depth
      if ($depth -ge 14) { continue }
      try {
        $children = @()
        $child = $walker.GetFirstChild($el)
        while ($child -ne $null) {
          $children += $child
          $child = $walker.GetNextSibling($child)
          if ($children.Count -ge 120) { break }
        }
        for ($i = $children.Count - 1; $i -ge 0; $i--) {
          $stack.Push(@{ el = $children[$i]; depth = $depth + 1 })
        }
      } catch { }
    }
  }

  $fgHwnd = [DshUiaNative]::GetForegroundWindow()
  $fgInfo = Get-HwndInfo $fgHwnd
  if ($Scope -eq 'all') {
    $top = @()
    $child = $walker.GetFirstChild($root)
    while ($child -ne $null) {
      $top += $child
      $child = $walker.GetNextSibling($child)
      if ($top.Count -ge 30) { break }
    }
    foreach ($win in $top) {
      if ($elements.Count -ge $Max) { break }
      $title = ''
      try { $title = [string]$win.Current.Name } catch { $title = '' }
      Walk $win $title
    }
  } else {
    $start = $null
    try { $start = [System.Windows.Automation.AutomationElement]::FromHandle($fgHwnd) } catch { $start = $null }
    if ($start -eq $null) { $start = $root }
    Walk $start $fgInfo.title
  }
  $result = [ordered]@{
    ok = $true
    scope = $Scope
    count = $elements.Count
    truncated = [bool]$truncated
    elapsedMs = $sw.ElapsedMilliseconds
    foreground = $fgInfo
    elements = $elements
  }
} catch {
  $result = [ordered]@{ ok = $false; error = $_.Exception.Message }
}
Write-Output ($result | ConvertTo-Json -Compress -Depth 6)

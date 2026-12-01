# Red "pointer lock" frame: four click-through bars around every monitor.
#
# The host writes {"expiresAt":<epoch ms>} to the control file on every pointer
# action; the frame is visible while now < expiresAt. It hides itself, and the
# process exits after LifetimeMs of continuous hiding, so a crashed host can
# never leave the frame on screen forever.
#
# It never takes focus (WS_EX_NOACTIVATE, ShowWithoutActivation) and never
# swallows a click (WS_EX_TRANSPARENT), so the user can keep working even while
# the frame is up.
param(
  [Parameter(Mandatory = $true)][string]$ControlFile,
  [Parameter(Mandatory = $true)][string]$PidFile,
  [int]$Thickness = 6,
  [string]$Color = '#ff2d2d',
  [int]$PulseMs = 520,
  [int]$LifetimeMs = 60000
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class DshOverlayNative {
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
'@

# Physical pixels only: bars must line up with the monitor bounds the capture
# and pointer scripts report.
try {
  if (-not [DshOverlayNative]::SetProcessDpiAwarenessContext([IntPtr]-4)) {
    [void][DshOverlayNative]::SetProcessDPIAware()
  }
} catch { }

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$code = @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Text.RegularExpressions;
using System.Windows.Forms;

public class DshBorderBar : Form {
    public DshBorderBar(Rectangle bounds, Color color) {
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        Bounds = bounds;
        TopMost = true;
        BackColor = color;
        MinimumSize = Size.Empty;
        MaximumSize = Size.Empty;
    }
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
        get {
            CreateParams cp = base.CreateParams;
            cp.ExStyle |= 0x00000080 | 0x08000000 | 0x00000020;
            return cp;
        }
    }
    protected override void WndProc(ref Message m) {
        // WM_NCHITTEST -> HTTRANSPARENT keeps the frame out of every hit test,
        // including the corners WinForms handles itself.
        if (m.Msg == 0x0084) { m.Result = (IntPtr)(-1); return; }
        base.WndProc(ref m);
    }
}

public class DshBorderOverlay {
    readonly List<DshBorderBar> bars = new List<DshBorderBar>();
    readonly string controlFile;
    readonly string pidFile;
    readonly int lifetimeMs;
    readonly int pulseMs;
    Color baseColor;
    Color hotColor;
    string colorHex;
    readonly Timer timer = new Timer();
    bool visible;
    long lastVisibleAt;
    long lastPulseAt;
    long lastBeatAt;
    bool hot;

    public DshBorderOverlay(string controlFile, string pidFile, int thickness, string color, int pulseMs, int lifetimeMs) {
        this.controlFile = controlFile;
        this.pidFile = pidFile;
        this.pulseMs = Math.Max(0, pulseMs);
        this.lifetimeMs = Math.Max(5000, lifetimeMs);
        colorHex = color;
        baseColor = ColorTranslator.FromHtml(color);
        hotColor = Lighten(baseColor, 70);
        int t = Math.Max(2, thickness);
        foreach (Screen screen in Screen.AllScreens) {
            Rectangle b = screen.Bounds;
            bars.Add(new DshBorderBar(new Rectangle(b.X, b.Y, b.Width, t), baseColor));
            bars.Add(new DshBorderBar(new Rectangle(b.X, b.Y + b.Height - t, b.Width, t), baseColor));
            bars.Add(new DshBorderBar(new Rectangle(b.X, b.Y + t, t, b.Height - 2 * t), baseColor));
            bars.Add(new DshBorderBar(new Rectangle(b.X + b.Width - t, b.Y + t, t, b.Height - 2 * t), baseColor));
        }
        lastVisibleAt = Now();
        timer.Interval = 100;
        timer.Tick += delegate { Tick(); };
    }

    static Color Lighten(Color c, int amount) {
        return Color.FromArgb(c.A, Math.Min(255, c.R + amount), Math.Min(255, c.G + amount), Math.Min(255, c.B + amount));
    }

    static long Now() { return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); }

    static long ReadExpiry(string path) {
        try {
            string text = File.ReadAllText(path);
            Match m = Regex.Match(text, "\"expiresAt\"\\s*:\\s*([0-9]+)");
            if (m.Success) { return long.Parse(m.Groups[1].Value); }
        } catch { }
        return 0;
    }

    /** The color the host last asked for, as "#rrggbb"; null when the file omits it. */
    static string ReadColor(string path) {
        try {
            string text = File.ReadAllText(path);
            int key = text.IndexOf("\"color\"", StringComparison.Ordinal);
            if (key < 0) return null;
            int hash = text.IndexOf('#', key);
            if (hash < 0 || hash + 7 > text.Length) return null;
            string hex = text.Substring(hash, 7);
            int value;
            if (!int.TryParse(hex.Substring(1), System.Globalization.NumberStyles.HexNumber, null, out value)) return null;
            return hex;
        } catch { }
        return null;
    }

    /** Switch the frame color in place: red for an input lock, gray for a capture. */
    void ApplyColor(string hex) {
        if (hex == null || string.Equals(hex, colorHex, StringComparison.OrdinalIgnoreCase)) return;
        try {
            Color next = ColorTranslator.FromHtml(hex);
            colorHex = hex;
            baseColor = next;
            hotColor = Lighten(next, 70);
            foreach (DshBorderBar bar in bars) { bar.BackColor = hot ? hotColor : baseColor; }
        } catch { }
    }

    public void Start() {
        Tick();
        timer.Start();
    }

    void SetVisible(bool next) {
        if (next == visible) { return; }
        visible = next;
        foreach (DshBorderBar bar in bars) {
            if (next) { bar.Show(); bar.TopMost = true; } else { bar.Hide(); }
        }
        if (next) { lastVisibleAt = Now(); }
    }

    void Tick() {
        long now = Now();
        // Rewrite the pid file often enough that its mtime is a live heartbeat:
        // the host only trusts a frame whose heartbeat is fresh, so a stale pid
        // reused by an unrelated process can never suppress the frame.
        if (now - lastBeatAt >= 2000) {
            lastBeatAt = now;
            try { File.WriteAllText(pidFile, System.Diagnostics.Process.GetCurrentProcess().Id.ToString()); } catch { }
        }
        ApplyColor(ReadColor(controlFile));
        long expiresAt = ReadExpiry(controlFile);
        SetVisible(expiresAt > now);
        if (visible) {
            lastVisibleAt = now;
            if (pulseMs > 0 && now - lastPulseAt >= pulseMs) {
                lastPulseAt = now;
                hot = !hot;
                foreach (DshBorderBar bar in bars) { bar.BackColor = hot ? hotColor : baseColor; }
            }
            return;
        }
        if (now - lastVisibleAt > lifetimeMs) { Shutdown(); }
    }

    void Shutdown() {
        timer.Stop();
        foreach (DshBorderBar bar in bars) { bar.Hide(); bar.Dispose(); }
        bars.Clear();
        try { if (File.Exists(pidFile)) { File.Delete(pidFile); } } catch { }
        Application.ExitThread();
    }
}
'@

Add-Type -TypeDefinition $code -ReferencedAssemblies System.Windows.Forms, System.Drawing

# Single instance: a live pid means another frame already owns this desktop.
if (Test-Path -LiteralPath $PidFile) {
  $existing = 0
  try { $existing = [int](Get-Content -LiteralPath $PidFile -Raw) } catch { }
  if ($existing -gt 0) {
    try { Get-Process -Id $existing -ErrorAction Stop | Out-Null; exit 0 } catch { }
  }
}
Set-Content -LiteralPath $PidFile -Value $PID -Encoding Ascii

try {
  $overlay = New-Object DshBorderOverlay($ControlFile, $PidFile, $Thickness, $Color, $PulseMs, $LifetimeMs)
  $overlay.Start()
  [System.Windows.Forms.Application]::Run()
} finally {
  try { if (Test-Path -LiteralPath $PidFile) { Remove-Item -LiteralPath $PidFile -Force } } catch { }
}

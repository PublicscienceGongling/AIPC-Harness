# Thin click-through red/gray frame around every monitor, plus a global pause hotkey.
# Control JSON: {"expiresAt":<ms>,"color":"#rrggbb","hidden":<bool>}
# One full-screen borderless form per monitor; its Region is exactly the four thin edges,
# so thickness is not limited by WinForms' minimum form height.
param(
  [Parameter(Mandatory = $true)][string]$ControlFile,
  [Parameter(Mandatory = $true)][string]$PidFile,
  [int]$Thickness = 3,
  [string]$Color = '#ff2d2d',
  [int]$PulseMs = 0,
  [int]$LifetimeMs = 60000,
  [string]$PauseFile = ''
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class DshOverlayNative {
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
'@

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
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Windows.Forms;

public static class DshOverlayHotkey {
    [DllImport("user32.dll")] public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint modifiers, uint vk);
    [DllImport("user32.dll")] public static extern bool UnregisterHotKey(IntPtr hWnd, int id);
}

public class DshBorderFrame : Form {
    public Action OnHotkey;
    [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr hWnd, uint affinity);

    public DshBorderFrame(Rectangle bounds, int thickness, Color color) {
        AutoScaleMode = AutoScaleMode.None;
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        Bounds = bounds;
        TopMost = true;
        BackColor = color;
        MinimumSize = Size.Empty;
        MaximumSize = Size.Empty;
        int t = Math.Max(1, thickness);
        int w = bounds.Width, h = bounds.Height;
        Region region = new Region(new Rectangle(0, 0, w, t));
        region.Union(new Rectangle(0, h - t, w, t));
        region.Union(new Rectangle(0, t, t, h - 2 * t));
        region.Union(new Rectangle(w - t, t, t, h - 2 * t));
        Region = region;
    }
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
        get {
            CreateParams cp = base.CreateParams;
            cp.ExStyle |= 0x00000080 | 0x08000000 | 0x00000020;
            return cp;
        }
    }
    protected override void OnHandleCreated(EventArgs e) {
        base.OnHandleCreated(e);
        try { SetWindowDisplayAffinity(Handle, 0x00000011); } catch { }
    }
    protected override void WndProc(ref Message m) {
        if (m.Msg == 0x0084) { m.Result = (IntPtr)(-1); return; }
        if (m.Msg == 0x0312 && OnHotkey != null) { try { OnHotkey(); } catch { } return; }
        base.WndProc(ref m);
    }
}

public class DshBorderOverlay {
    readonly List<DshBorderFrame> frames = new List<DshBorderFrame>();
    readonly string controlFile;
    readonly string pidFile;
    readonly string pauseFile;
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

    public DshBorderOverlay(string controlFile, string pidFile, int thickness, string color, int pulseMs, int lifetimeMs, string pauseFile) {
        this.controlFile = controlFile;
        this.pidFile = pidFile;
        this.pauseFile = pauseFile;
        this.pulseMs = Math.Max(0, pulseMs);
        this.lifetimeMs = Math.Max(5000, lifetimeMs);
        colorHex = color;
        baseColor = ColorTranslator.FromHtml(color);
        hotColor = Lighten(baseColor, 40);
        foreach (Screen screen in Screen.AllScreens) {
            DshBorderFrame frame = new DshBorderFrame(screen.Bounds, thickness, baseColor);
            frame.OnHotkey = TogglePause;
            frames.Add(frame);
        }
        lastVisibleAt = Now();
        timer.Interval = 100;
        timer.Tick += delegate { Tick(); };
    }

    void TogglePause() {
        try {
            if (pauseFile != null && pauseFile != "") {
                if (File.Exists(pauseFile)) {
                    File.Delete(pauseFile);
                } else {
                    File.WriteAllText(pauseFile, "{\"paused\":true,\"at\":" + Now() + ",\"source\":\"hotkey\"}");
                }
            }
        } catch { }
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

    static bool ReadHidden(string path) {
        try {
            string text = File.ReadAllText(path);
            return text.IndexOf("\"hidden\":true", StringComparison.Ordinal) >= 0;
        } catch { return false; }
    }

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
        } catch { return null; }
    }

    void ApplyColor(string hex) {
        if (hex == null || string.Equals(hex, colorHex, StringComparison.OrdinalIgnoreCase)) return;
        try {
            Color next = ColorTranslator.FromHtml(hex);
            colorHex = hex;
            baseColor = next;
            hotColor = Lighten(next, 40);
            hot = false;
            foreach (DshBorderFrame frame in frames) { frame.BackColor = baseColor; }
        } catch { }
    }

    public void Start() {
        try {
            IntPtr h = frames.Count > 0 ? frames[0].Handle : IntPtr.Zero;
            if (h != IntPtr.Zero) {
                DshOverlayHotkey.RegisterHotKey(h, 0x4C41, 0x0003, 0x7B); // Ctrl+Alt+F12
            }
        } catch { }
        Tick();
        timer.Start();
    }

    void SetVisible(bool next) {
        if (next == visible) { return; }
        visible = next;
        foreach (DshBorderFrame frame in frames) {
            if (next) { frame.Show(); frame.TopMost = true; } else { frame.Hide(); }
        }
        if (next) { lastVisibleAt = Now(); }
    }

    void Tick() {
        long now = Now();
        if (now - lastBeatAt >= 2000) {
            lastBeatAt = now;
            try { File.WriteAllText(pidFile, System.Diagnostics.Process.GetCurrentProcess().Id.ToString()); } catch { }
        }
        ApplyColor(ReadColor(controlFile));
        long expiresAt = ReadExpiry(controlFile);
        bool hidden = ReadHidden(controlFile);
        SetVisible(expiresAt > now && !hidden);
        if (visible) {
            lastVisibleAt = now;
            if (pulseMs > 0 && now - lastPulseAt >= pulseMs) {
                lastPulseAt = now;
                hot = !hot;
                foreach (DshBorderFrame frame in frames) { frame.BackColor = hot ? hotColor : baseColor; }
            } else if (pulseMs <= 0 && hot) {
                hot = false;
                foreach (DshBorderFrame frame in frames) { frame.BackColor = baseColor; }
            }
            return;
        }
        if (now - lastVisibleAt > lifetimeMs) { Shutdown(); }
    }

    void Shutdown() {
        timer.Stop();
        try {
            IntPtr h = frames.Count > 0 ? frames[0].Handle : IntPtr.Zero;
            if (h != IntPtr.Zero) { DshOverlayHotkey.UnregisterHotKey(h, 0x4C41); }
        } catch { }
        foreach (DshBorderFrame frame in frames) { frame.Hide(); frame.Dispose(); }
        frames.Clear();
        try { if (File.Exists(pidFile)) { File.Delete(pidFile); } } catch { }
        Application.ExitThread();
    }
}
'@

Add-Type -TypeDefinition $code -ReferencedAssemblies System.Windows.Forms, System.Drawing

if (Test-Path -LiteralPath $PidFile) {
  $existing = 0
  try { $existing = [int](Get-Content -LiteralPath $PidFile -Raw) } catch { }
  if ($existing -gt 0) {
    try { Get-Process -Id $existing -ErrorAction Stop | Out-Null; exit 0 } catch { }
  }
}
Set-Content -LiteralPath $PidFile -Value $PID -Encoding Ascii

$errFile = Join-Path $env:TEMP 'aipc-overlay-error.txt'
try { Remove-Item -LiteralPath $errFile -Force -ErrorAction SilentlyContinue } catch { }
[System.Windows.Forms.Application]::SetUnhandledExceptionMode([System.Windows.Forms.UnhandledExceptionMode]::CatchException)
[System.Windows.Forms.Application]::add_ThreadException({ param($sender, $e) try { [System.IO.File]::AppendAllText($errFile, $e.Exception.ToString() + [Environment]::NewLine) } catch { } })

try {
  $overlay = New-Object DshBorderOverlay($ControlFile, $PidFile, $Thickness, $Color, $PulseMs, $LifetimeMs, $PauseFile)
  $overlay.Start()
  [System.Windows.Forms.Application]::Run()
} finally {
  try { if (Test-Path -LiteralPath $PidFile) { Remove-Item -LiteralPath $PidFile -Force } } catch { }
}

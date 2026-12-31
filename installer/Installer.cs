// DSH 屏幕与鼠标插件（dsh-screen-control）安装程序。
//
// 只做三件事：
//   1. 把内嵌的插件文件解压到 %LOCALAPPDATA%\DSH Screen Control\plugin；
//   2. 调用 DSH 自带的官方 CLI（resources\app.asar\lib\desktop-cli.js + 内置 pnpm）
//      执行 `plugin add file:<payload>`，由 DSH 自己写 package.json、更新锁文件、
//      维护 bundle 列表并做兼容性检查；
//   3. 可选：卸载（`plugin remove`）并删除解压目录。
//
// 因此本程序从不手写 profile 的 package.json 或 cordis.patch.yml。
//
// 用法：setup.exe [/silent] [/uninstall] [/profile <名字>] [/dsh <exe>] [/no-launch] [/log <文件>]

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("AIPC Harness 安装程序")]
[assembly: AssemblyProduct("AIPC Harness")]
[assembly: AssemblyDescription("AIPC Harness: 为 DeepSeek Harness Desktop 安装屏幕实况、鼠标与键盘操控能力")]
[assembly: AssemblyCompany("AIPC Harness")]
[assembly: AssemblyVersion("2.0.0.0")]
[assembly: AssemblyFileVersion("2.0.0.0")]
[assembly: AssemblyInformationalVersion("2.0.0-beta.4")]

namespace DshScreenControlSetup
{
    internal static class Payload
    {
        // 资源名 -> 包内相对路径。资源名在编译时写入，顺序即解压顺序。
        internal static readonly string[][] Files =
        {
            new string[] { "p00", "package.json" },
            new string[] { "p01", "cordis.patch.yml" },
            new string[] { "p02", "index.js" },
            new string[] { "p03", "icon.svg" },
            new string[] { "p04", "README.md" },
            new string[] { "p05", "lib\\capture.ps1" },
            new string[] { "p06", "lib\\pointer.ps1" },
            new string[] { "p07", "lib\\keyboard.ps1" },
            new string[] { "p08", "lib\\overlay.ps1" },
            new string[] { "p09", "locale\\en.json" },
            new string[] { "p10", "locale\\zh.json" },
            new string[] { "p11", "docs\\DETAIL.md" },
            new string[] { "p12", "docs\\DETAIL.zh.md" },
            new string[] { "p13", "docs\\preview.svg" },
            new string[] { "p14", "lib\\windows.ps1" },
            new string[] { "p15", "lib\\ui.ps1" },
            new string[] { "p16", "lib\\confirm.ps1" },
            new string[] { "p17", "ui-routes.js" },
            new string[] { "p18", "lib\\client.js" },
        };

        /** Read one embedded resource as UTF-8 text; null when the payload lacks it. */
        internal static string ReadText(string resource)
        {
            Assembly assembly = Assembly.GetExecutingAssembly();
            using (Stream source = assembly.GetManifestResourceStream(resource))
            {
                if (source == null) return null;
                using (StreamReader reader = new StreamReader(source, Encoding.UTF8))
                    return reader.ReadToEnd();
            }
        }

        /** First string value of the "version" key in a package manifest. */
        internal static string ManifestVersion(string manifest)
        {
            if (manifest == null) return null;
            int key = manifest.IndexOf("\"version\"", StringComparison.Ordinal);
            if (key < 0) return null;
            int colon = manifest.IndexOf(':', key);
            if (colon < 0) return null;
            int first = manifest.IndexOf('"', colon + 1);
            if (first < 0) return null;
            int last = manifest.IndexOf('"', first + 1);
            if (last < 0) return null;
            return manifest.Substring(first + 1, last - first - 1);
        }

        /** The payload's own package version, so an upgrade can avoid remove+add. */
        internal static string Version()
        {
            return ManifestVersion(ReadText("p00"));
        }

        /**
         * Copy the payload over an installed package directory.
         *
         * pnpm caches a file: dependency by its specifier, so re-running `add`
         * ("Already up to date") leaves the old files in place. Writing the
         * payload files over the installed directory is the only fast, offline
         * way to make an upgrade actually land.
         */
        internal static int SyncInto(string installedDir, string payloadDir, Action<string> log)
        {
            int copied = 0;
            int unchanged = 0;
            foreach (string[] entry in Files)
            {
                string source = Path.Combine(payloadDir, entry[1]);
                if (!File.Exists(source)) continue;
                string target = Path.Combine(installedDir, entry[1]);
                if (SameFile(source, target)) { unchanged++; continue; }
                string directory = Path.GetDirectoryName(target);
                if (!String.IsNullOrEmpty(directory)) Directory.CreateDirectory(directory);
                CopyWithRetry(source, target);
                copied++;
            }
            log("  已同步 " + copied + " 个文件（" + unchanged + " 个已是最新）到 " + installedDir);
            return copied;
        }

        private static bool SameFile(string left, string right)
        {
            try
            {
                FileInfo a = new FileInfo(left);
                FileInfo b = new FileInfo(right);
                if (!b.Exists || a.Length != b.Length) return false;
                return Hash(left) == Hash(right);
            }
            catch (Exception) { return false; }
        }

        private static string Hash(string path)
        {
            using (System.Security.Cryptography.SHA256 sha = System.Security.Cryptography.SHA256.Create())
            using (FileStream stream = File.OpenRead(path))
                return BitConverter.ToString(sha.ComputeHash(stream));
        }

        /** A running host may hold a manifest open for a moment; retry instead of failing the install. */
        private static void CopyWithRetry(string source, string target)
        {
            for (int attempt = 0; ; attempt++)
            {
                try
                {
                    File.Copy(source, target, true);
                    return;
                }
                catch (Exception error)
                {
                    bool transient = error is IOException || error is UnauthorizedAccessException;
                    if (!transient || attempt >= 14) throw;
                    Thread.Sleep(200);
                }
            }
        }

        internal static void Extract(string root, Action<string> log)
        {
            Assembly assembly = Assembly.GetExecutingAssembly();
            foreach (string[] entry in Files)
            {
                string target = Path.Combine(root, entry[1]);
                string directory = Path.GetDirectoryName(target);
                if (!String.IsNullOrEmpty(directory)) Directory.CreateDirectory(directory);
                using (Stream source = assembly.GetManifestResourceStream(entry[0]))
                {
                    if (source == null) throw new InvalidOperationException("安装包缺少内嵌文件: " + entry[0]);
                    using (FileStream output = new FileStream(target, FileMode.Create, FileAccess.Write, FileShare.None))
                    {
                        source.CopyTo(output);
                    }
                }
                log("  " + entry[1]);
            }
        }
    }

    internal sealed class SetupContext
    {
        public string Profile = "desktop";
        public string Home;
        public string DshExe;
        public bool Silent;
        public bool NoLaunch;
        public bool Uninstall;
        public bool Relaunch;
        public bool Force;
        public Action<string> Log = delegate { };
        public Action<string> Error = delegate { };

        public string PayloadRoot
        {
            get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DSH Screen Control"); }
        }

        public string PluginDir
        {
            get { return Path.Combine(PayloadRoot, "plugin"); }
        }

        public string LogFile
        {
            get { return Path.Combine(PayloadRoot, "install.log"); }
        }

        public string ProfileDir
        {
            get
            {
                string home = Home;
                if (String.IsNullOrEmpty(home))
                {
                    home = Environment.GetEnvironmentVariable("DSH_HOME");
                    if (String.IsNullOrEmpty(home))
                        home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".dsh");
                }
                return Path.Combine(Path.Combine(home, "profiles"), Profile);
            }
        }

        public string CliScript
        {
            get
            {
                if (String.IsNullOrEmpty(DshExe)) return null;
                string dir = Path.GetDirectoryName(DshExe);
                string asar = Path.Combine(Path.Combine(dir, "resources"), "app.asar");
                // app.asar 是一个文件：Win32 看不到它内部，Electron 的 Node 模式能直接执行其中的脚本。
                if (!File.Exists(asar)) return null;
                return Path.Combine(asar, Path.Combine("lib", "desktop-cli.js"));
            }
        }
    }

    internal static class Locator
    {
        private const string ExeName = "DSH NEXT.exe";

        internal static string FindDshExe()
        {
            string fromProcess = FromRunningProcess();
            if (fromProcess != null) return fromProcess;

            string fromAppPaths = FromAppPaths();
            if (fromAppPaths != null) return fromAppPaths;

            string fromUninstall = FromUninstallEntries();
            if (fromUninstall != null) return fromUninstall;

            string[] candidates = new string[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs\\DSH NEXT\\" + ExeName),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "DSH NEXT\\" + ExeName),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "DSH NEXT\\" + ExeName),
            };
            foreach (string candidate in candidates)
                if (File.Exists(candidate)) return candidate;
            return null;
        }

        private static string FromRunningProcess()
        {
            foreach (Process process in Process.GetProcesses())
            {
                try
                {
                    string path = process.MainModule != null ? process.MainModule.FileName : null;
                    if (!String.IsNullOrEmpty(path)
                        && String.Equals(Path.GetFileName(path), ExeName, StringComparison.OrdinalIgnoreCase)
                        && File.Exists(path))
                        return path;
                }
                catch (Exception) { /* 受保护或已退出的进程，跳过 */ }
            }
            return null;
        }

        private static string FromAppPaths()
        {
            string[][] places = new string[][]
            {
                new string[] { "HKEY_CURRENT_USER", "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\" + ExeName },
                new string[] { "HKEY_LOCAL_MACHINE", "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\" + ExeName },
            };
            foreach (string[] place in places)
            {
                try
                {
                    RegistryKey root = place[0] == "HKEY_CURRENT_USER" ? Registry.CurrentUser : Registry.LocalMachine;
                    using (RegistryKey key = root.OpenSubKey(place[1]))
                    {
                        if (key == null) continue;
                        object value = key.GetValue("");
                        if (value is string && File.Exists((string)value)) return (string)value;
                    }
                }
                catch (Exception) { }
            }
            return null;
        }

        private static string FromUninstallEntries()
        {
            string[][] places = new string[][]
            {
                new string[] { "HKEY_LOCAL_MACHINE", "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall" },
                new string[] { "HKEY_LOCAL_MACHINE", "SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall" },
                new string[] { "HKEY_CURRENT_USER", "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall" },
            };
            foreach (string[] place in places)
            {
                try
                {
                    RegistryKey root = place[0] == "HKEY_CURRENT_USER" ? Registry.CurrentUser : Registry.LocalMachine;
                    using (RegistryKey uninstall = root.OpenSubKey(place[1]))
                    {
                        if (uninstall == null) continue;
                        foreach (string name in uninstall.GetSubKeyNames())
                        {
                            using (RegistryKey entry = uninstall.OpenSubKey(name))
                            {
                                if (entry == null) continue;
                                object displayName = entry.GetValue("DisplayName");
                                if (!(displayName is string) || ((string)displayName).IndexOf("DSH", StringComparison.OrdinalIgnoreCase) < 0) continue;
                                string found = ExeFromEntry(entry);
                                if (found != null) return found;
                            }
                        }
                    }
                }
                catch (Exception) { /* 注册表不可读时继续找下一个位置 */ }
            }
            return null;
        }

        private static string ExeFromEntry(RegistryKey entry)
        {
            object installLocation = entry.GetValue("InstallLocation");
            if (installLocation is string && ((string)installLocation).Length > 0)
            {
                string candidate = Path.Combine((string)installLocation, ExeName);
                if (File.Exists(candidate)) return candidate;
            }

            object displayIcon = entry.GetValue("DisplayIcon");
            if (displayIcon is string && ((string)displayIcon).Length > 0)
            {
                string icon = ((string)displayIcon).Trim().Trim('"');
                int comma = icon.LastIndexOf(',');
                if (comma > 2) icon = icon.Substring(0, comma);
                string directory = Path.GetDirectoryName(icon);
                if (!String.IsNullOrEmpty(directory))
                {
                    string candidate = Path.Combine(directory, ExeName);
                    if (File.Exists(candidate)) return candidate;
                }
            }

            object uninstall = entry.GetValue("UninstallString");
            if (uninstall is string && ((string)uninstall).Length > 0)
            {
                string command = ((string)uninstall).Trim();
                string path;
                if (command.StartsWith("\"", StringComparison.Ordinal))
                {
                    int end = command.IndexOf('"', 1);
                    path = end > 1 ? command.Substring(1, end - 1) : command;
                }
                else
                {
                    int space = command.IndexOf(' ');
                    path = space > 0 ? command.Substring(0, space) : command;
                }
                string directory = Path.GetDirectoryName(path);
                if (!String.IsNullOrEmpty(directory))
                {
                    string candidate = Path.Combine(directory, ExeName);
                    if (File.Exists(candidate)) return candidate;
                }
            }
            return null;
        }
    }

    internal static class Runner
    {
        internal static string Quote(string value)
        {
            if (value == null || value.Length == 0) return "\"\"";
            StringBuilder builder = new StringBuilder();
            builder.Append('"');
            int backslashes = 0;
            foreach (char c in value)
            {
                if (c == '\\')
                {
                    backslashes++;
                    builder.Append(c);
                }
                else if (c == '"')
                {
                    builder.Append('\\', backslashes * 2 + 1);
                    builder.Append('"');
                    backslashes = 0;
                }
                else
                {
                    builder.Append('\\', backslashes);
                    backslashes = 0;
                    builder.Append(c);
                }
            }
            builder.Append('\\', backslashes * 2);
            builder.Append('"');
            return builder.ToString();
        }

        private static volatile Process current;

        /** Kill the running CLI and its pnpm children (cancel action or timeout). */
        internal static void Cancel()
        {
            Process process = current;
            if (process == null) return;
            try
            {
                ProcessStartInfo kill = new ProcessStartInfo("taskkill", "/PID " + process.Id + " /T /F");
                kill.UseShellExecute = false;
                kill.CreateNoWindow = true;
                Process.Start(kill);
            }
            catch (Exception) { /* already gone */ }
            try { process.Kill(); } catch (Exception) { }
        }

        internal static int RunCli(SetupContext ctx, string[] args, out string output, int timeoutMs = 300000)
        {
            string cli = ctx.CliScript;
            if (cli == null)
                throw new InvalidOperationException("找不到 DSH 命令行入口（" + (ctx.DshExe ?? "DSH 目录未知") + " 下没有 resources\\app.asar）；请确认安装的是 DSH NEXT 桌面版。");

            StringBuilder commandLine = new StringBuilder(Quote(cli));
            foreach (string argument in args) commandLine.Append(' ').Append(Quote(argument));

            ProcessStartInfo start = new ProcessStartInfo(ctx.DshExe, commandLine.ToString());
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.RedirectStandardInput = true;
            start.RedirectStandardOutput = true;
            start.RedirectStandardError = true;
            start.StandardOutputEncoding = Encoding.UTF8;
            start.StandardErrorEncoding = Encoding.UTF8;
            start.WorkingDirectory = Path.GetDirectoryName(ctx.DshExe);
            start.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1";
            start.EnvironmentVariables["DSH_DESKTOP_DEFAULT_PROFILE"] = ctx.Profile;

            ctx.Log("> " + Path.GetFileName(ctx.DshExe) + " " + String.Join(" ", args));
            using (Process process = Process.Start(start))
            {
                current = process;
                try
                {
                    // A GUI parent has no usable stdin; closing the redirected pipe
                    // gives the child an immediate EOF instead of a blocked read.
                    try { process.StandardInput.Close(); } catch (Exception) { }

                    StringBuilder text = new StringBuilder();
                    DataReceivedEventHandler collect = delegate (object sender, DataReceivedEventArgs e)
                    {
                        if (e.Data == null) return;
                        text.AppendLine(e.Data);
                        // 逐行转出：pnpm 卡住时日志能指出停在哪一步。
                        ctx.Log("  " + e.Data);
                    };
                    process.OutputDataReceived += collect;
                    process.ErrorDataReceived += collect;
                    process.BeginOutputReadLine();
                    process.BeginErrorReadLine();

                    if (!process.WaitForExit(timeoutMs))
                    {
                        Cancel();
                        process.WaitForExit(5000);
                        throw new TimeoutException("DSH 插件命令超过 " + (timeoutMs / 1000) + " 秒没有结束，已终止。请先完全退出 DSH 后重试；仍卡住请把 install.log 发给我。");
                    }
                    process.WaitForExit();
                    output = text.ToString().Trim();
                    return process.ExitCode;
                }
                finally
                {
                    current = null;
                }
            }
        }
    }

    internal static class Operations
    {
        /** Whether this process runs with an elevated (administrator) token. */
        internal static bool IsElevated()
        {
            try
            {
                System.Security.Principal.WindowsIdentity identity = System.Security.Principal.WindowsIdentity.GetCurrent();
                System.Security.Principal.WindowsPrincipal principal = new System.Security.Principal.WindowsPrincipal(identity);
                return principal.IsInRole(System.Security.Principal.WindowsBuiltInRole.Administrator);
            }
            catch (Exception) { return false; }
        }

        /**
         * Start DSH with the shell's token, not this installer's.
         *
         * setup.exe now requires administrator, and starting DSH directly would
         * make the whole app run elevated. explorer.exe is spawned by the
         * interactive shell, so the path argument is launched unelevated.
         */
        internal static bool StartDsh(SetupContext ctx)
        {
            if (ctx.DshExe == null) return false;
            try
            {
                ProcessStartInfo start = IsElevated()
                    ? new ProcessStartInfo("explorer.exe", "\"" + ctx.DshExe + "\"")
                    : new ProcessStartInfo(ctx.DshExe);
                start.UseShellExecute = true;
                start.WorkingDirectory = Path.GetDirectoryName(ctx.DshExe);
                Process.Start(start);
                return true;
            }
            catch (Exception error)
            {
                ctx.Log("启动 DSH 失败: " + error.Message);
                return false;
            }
        }

        /** The installed package version, or null when its manifest is missing. */
        private static string InstalledVersion(string directory)
        {
            try
            {
                string manifest = Path.Combine(directory, "package.json");
                return File.Exists(manifest) ? Payload.ManifestVersion(File.ReadAllText(manifest)) : null;
            }
            catch (Exception) { return null; }
        }

        /** Whether the profile manifest's dsh.profile.bundles array lists name. */
        private static bool BundlesContain(string manifest, string name)
        {
            int index = manifest.IndexOf("\"bundles\"", StringComparison.Ordinal);
            if (index < 0) return false;
            int end = manifest.IndexOf(']', index);
            if (end < 0) return false;
            return manifest.Substring(index, end - index).Contains("\"" + name + "\"");
        }

        /** Close the windowed DSH process gracefully, wait for the whole tree, then start it again. */
        internal static bool RestartDsh(SetupContext ctx)
        {
            if (ctx.DshExe == null) return false;
            foreach (Process process in DshProcesses(ctx.DshExe))
            {
                try
                {
                    // Renderer/GPU/utility processes share the image and own no window;
                    // only the windowed process can be asked to close.
                    if (process.MainWindowHandle != IntPtr.Zero) process.CloseMainWindow();
                }
                catch (Exception) { /* 进程已退出或不可访问 */ }
            }

            bool stopped = false;
            for (int attempt = 0; attempt < 20 && !stopped; attempt++)
            {
                Thread.Sleep(500);
                stopped = DshProcesses(ctx.DshExe).Count == 0;
            }
            if (!stopped)
            {
                ctx.Log("DSH 没有自动退出，请手动完全退出后再打开。");
                return false;
            }
            Thread.Sleep(700);
            if (!StartDsh(ctx)) return false;
            ctx.Log("已重新启动 DSH。");
            return true;
        }

        internal static bool Install(SetupContext ctx)
        {
            if (ctx.DshExe == null) ctx.DshExe = Locator.FindDshExe();
            ctx.Log("权限: " + (IsElevated() ? "管理员" : "普通用户（若需要写系统位置请以管理员身份运行）"));
            ctx.Log("DSH: " + (ctx.DshExe ?? "(未找到)"));
            ctx.Log("配置档案: " + ctx.Profile + "  (" + ctx.ProfileDir + ")");
            if (ctx.DshExe == null) { ctx.Error("没有找到 DSH NEXT 安装目录，请用 /dsh 指定 DSH NEXT.exe 的完整路径。"); return false; }
            if (!Directory.Exists(ctx.ProfileDir)) { ctx.Error("配置档案目录不存在：" + ctx.ProfileDir + "\r\n请先启动一次 DSH 并完成初始化，然后再运行本安装程序。"); return false; }

            bool running = IsDshRunning(ctx.DshExe);
            if (running) ctx.Log("提示: DSH 正在运行，安装会在重启 DSH 后生效。");

            ctx.Log("解压插件到 " + ctx.PluginDir);
            if (Directory.Exists(ctx.PluginDir)) Directory.Delete(ctx.PluginDir, true);
            Directory.CreateDirectory(ctx.PluginDir);
            Payload.Extract(ctx.PluginDir, ctx.Log);

            string manifestPath = Path.Combine(ctx.ProfileDir, "package.json");
            string before = File.Exists(manifestPath) ? File.ReadAllText(manifestPath) : "";
            bool dependencyPresent = before.Contains("\"dsh-screen-control\"");
            bool bundleListed = BundlesContain(before, "dsh-screen-control");
            string installedDir = Path.Combine(Path.Combine(ctx.ProfileDir, "node_modules"), "dsh-screen-control");
            bool packagePresent = Directory.Exists(installedDir);
            string installedVersion = InstalledVersion(installedDir);
            string payloadVersion = Payload.Version();
            ctx.Log("目标版本: " + (payloadVersion ?? "(未知)") + "；已装版本: " + (installedVersion ?? "(无)"));

            if (!ctx.Force && packagePresent && dependencyPresent && bundleListed && installedVersion == payloadVersion)
            {
                ctx.Log("已经是这个版本，不需要重复安装（要强制刷新请加 /force 参数）。");
                return true;
            }
            if (dependencyPresent && !packagePresent)
            {
                ctx.Log("检测到包目录缺失（上次安装被中断），直接重新安装。");
            }
            if (ctx.Force && dependencyPresent)
            {
                ctx.Log("强制重装：先移除旧版本…");
                string oldOutput;
                try { Runner.RunCli(ctx, new string[] { "plugin", "remove", "dsh-screen-control" }, out oldOutput); }
                catch (Exception error) { ctx.Log("移除旧版本时出错（继续安装）: " + error.Message); }
            }

            ctx.Log("调用 DSH 官方安装通道 …");
            string output;
            int code;
            try
            {
                code = Runner.RunCli(ctx, new string[] { "plugin", "add", "file:" + ctx.PluginDir }, out output);
            }
            catch (Exception error)
            {
                ctx.Error(error.Message);
                return false;
            }
            if (output.Length > 0) ctx.Log(output);
            if (code != 0) { ctx.Error("安装失败（退出码 " + code + "）。上面是 DSH 的输出。"); return false; }

            string after = File.ReadAllText(manifestPath);
            if (!after.Contains("\"dsh-screen-control\""))
            {
                ctx.Error("命令成功返回，但 " + manifestPath + " 里没有出现 dsh-screen-control；请打开 DSH 的插件页确认。");
                return false;
            }
            if (!BundlesContain(after, "dsh-screen-control"))
            {
                // The CLI writes the bundle list after pnpm; an interrupted run can
                // leave the package installed but unlisted. Adding again is idempotent.
                ctx.Log("bundle 列表里还没有这个插件，重新登记一次…");
                string retryOutput;
                int retryCode;
                try { retryCode = Runner.RunCli(ctx, new string[] { "plugin", "add", "file:" + ctx.PluginDir }, out retryOutput); }
                catch (Exception error) { ctx.Error(error.Message); return false; }
                if (retryOutput.Length > 0) ctx.Log(retryOutput);
                after = File.ReadAllText(manifestPath);
                if (retryCode != 0 || !BundlesContain(after, "dsh-screen-control"))
                {
                    ctx.Error("插件包已安装，但没能写进 dsh.profile.bundles。请打开 DSH 的插件页手动启用一次，或重启 DSH 后再运行本程序。");
                    return false;
                }
            }

            // pnpm keeps its cached copy of a file: dependency, so an upgrade that
            // changes only the payload still needs the files written over it.
            if (Directory.Exists(installedDir))
            {
                Payload.SyncInto(installedDir, ctx.PluginDir, ctx.Log);
                string synced = InstalledVersion(installedDir);
                if (synced != payloadVersion)
                {
                    ctx.Error("插件文件同步后版本仍是 " + (synced ?? "(未知)") + "，期望 " + (payloadVersion ?? "(未知)") + "；请加 /force 重装。");
                    return false;
                }
            }
            else
            {
                ctx.Error("安装后仍然找不到 " + installedDir + "；请加 /force 重装。");
                return false;
            }

            ctx.Log("");
            ctx.Log("安装完成（依赖与 bundle 列表均已确认）。");
            ctx.Log(IsDshRunning(ctx.DshExe)
                ? "DSH 正在运行：必须完全退出并重新打开 DSH，插件才会加载。"
                : "启动 DSH，然后新开一个会话说「看看我的屏幕」。");
            ctx.Log("重启 DSH 后请不要再在插件页切换本插件（运行中的热挂载会和正式那一行重复）。");
            ctx.Log("红框会在 DSH 操控鼠标时出现在屏幕四周。");
            return true;
        }

        internal static bool Uninstall(SetupContext ctx)
        {
            if (ctx.DshExe == null) ctx.DshExe = Locator.FindDshExe();
            if (ctx.DshExe == null) { ctx.Error("没有找到 DSH NEXT 安装目录，请用 /dsh 指定。"); return false; }
            string manifestPath = Path.Combine(ctx.ProfileDir, "package.json");
            bool installed = File.Exists(manifestPath) && File.ReadAllText(manifestPath).Contains("\"dsh-screen-control\"");
            if (!installed)
            {
                ctx.Log("配置档案里没有 dsh-screen-control，跳过包移除。");
            }
            else
            {
                ctx.Log("从配置档案移除 dsh-screen-control …");
                string output;
                int code;
                try
                {
                    code = Runner.RunCli(ctx, new string[] { "plugin", "remove", "dsh-screen-control" }, out output);
                }
                catch (Exception error)
                {
                    ctx.Error(error.Message);
                    return false;
                }
                if (output.Length > 0) ctx.Log(output);
                if (code != 0) { ctx.Error("卸载失败（退出码 " + code + "）。上面是 DSH 的输出。"); return false; }
            }

            ctx.Log("删除 " + ctx.PluginDir);
            try { if (Directory.Exists(ctx.PluginDir)) Directory.Delete(ctx.PluginDir, true); }
            catch (Exception error) { ctx.Log("警告: 无法删除解压目录: " + error.Message); }
            ctx.Log("卸载完成。");
            return true;
        }

        /** Every live process whose image is exactly exe. */
        private static System.Collections.Generic.List<Process> DshProcesses(string exe)
        {
            System.Collections.Generic.List<Process> found = new System.Collections.Generic.List<Process>();
            foreach (Process process in Process.GetProcesses())
            {
                try
                {
                    if (process.MainModule != null && String.Equals(process.MainModule.FileName, exe, StringComparison.OrdinalIgnoreCase))
                        found.Add(process);
                }
                catch (Exception) { /* 其他用户或已退出 */ }
            }
            return found;
        }

        internal static bool IsDshRunning(string exe)
        {
            foreach (Process process in Process.GetProcesses())
            {
                try
                {
                    if (process.MainModule != null &&
                        String.Equals(process.MainModule.FileName, exe, StringComparison.OrdinalIgnoreCase))
                        return true;
                }
                catch (Exception) { /* 其他用户的进程 */ }
            }
            return false;
        }
    }

    internal sealed class MainForm : Form
    {
        private readonly SetupContext context = new SetupContext();
        private readonly TextBox logBox = new TextBox();
        private readonly Label dshLabel = new Label();
        private readonly Label profileLabel = new Label();
        private readonly Button installButton = new Button();
        private readonly Button uninstallButton = new Button();
        private readonly Button closeButton = new Button();
        private readonly CheckBox launchBox = new CheckBox();
        private LogWriter fileLog;
        private bool busy;

        internal MainForm()
        {
            Text = "AIPC Harness 安装程序 (beta 2.0)";
            AutoScaleMode = AutoScaleMode.Dpi;
            AutoScaleDimensions = new SizeF(96F, 96F);
            ClientSize = new Size(680, 470);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            Font = new Font("Microsoft YaHei UI", 9F);

            TableLayoutPanel root = new TableLayoutPanel();
            root.Dock = DockStyle.Fill;
            root.Padding = new Padding(18, 14, 18, 12);
            root.ColumnCount = 1;
            root.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
            root.RowCount = 4;
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.Percent, 100F));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            Controls.Add(root);

            Label title = new Label();
            title.Text = "AIPC Harness · 屏幕实况 + 鼠标键盘操控";
            title.Font = new Font("Microsoft YaHei UI", 12F, FontStyle.Bold);
            title.AutoSize = true;
            title.Margin = new Padding(0, 0, 0, 10);
            root.Controls.Add(title, 0, 0);

            TableLayoutPanel info = new TableLayoutPanel();
            info.Dock = DockStyle.Fill;
            info.AutoSize = true;
            info.ColumnCount = 1;
            info.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
            info.Margin = new Padding(0, 0, 0, 8);
            dshLabel.AutoSize = true;
            dshLabel.MaximumSize = new Size(1100, 0);
            dshLabel.Margin = new Padding(0);
            profileLabel.AutoSize = true;
            profileLabel.MaximumSize = new Size(1100, 0);
            profileLabel.Margin = new Padding(0, 4, 0, 0);
            info.Controls.Add(dshLabel, 0, 0);
            info.Controls.Add(profileLabel, 0, 1);
            root.Controls.Add(info, 0, 1);

            logBox.Multiline = true;
            logBox.ReadOnly = true;
            logBox.ScrollBars = ScrollBars.Vertical;
            logBox.Dock = DockStyle.Fill;
            logBox.BackColor = Color.FromArgb(250, 250, 252);
            logBox.Font = new Font("Consolas", 9F);
            logBox.Margin = new Padding(0, 0, 0, 10);
            root.Controls.Add(logBox, 0, 2);

            TableLayoutPanel bottom = new TableLayoutPanel();
            bottom.Dock = DockStyle.Fill;
            bottom.AutoSize = true;
            bottom.ColumnCount = 2;
            bottom.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
            bottom.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            bottom.Margin = new Padding(0);
            launchBox.Text = "安装完成后启动 DSH";
            launchBox.AutoSize = true;
            launchBox.Checked = true;
            launchBox.Anchor = AnchorStyles.Left;
            launchBox.Margin = new Padding(0, 8, 0, 0);
            bottom.Controls.Add(launchBox, 0, 0);

            FlowLayoutPanel actions = new FlowLayoutPanel();
            actions.AutoSize = true;
            actions.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            actions.FlowDirection = FlowDirection.LeftToRight;
            actions.WrapContents = false;
            actions.Anchor = AnchorStyles.Right;
            actions.Margin = new Padding(0);

            installButton.Text = "安装";
            uninstallButton.Text = "卸载";
            closeButton.Text = "关闭";
            foreach (Button button in new Button[] { installButton, uninstallButton, closeButton })
            {
                button.AutoSize = true;
                button.AutoSizeMode = AutoSizeMode.GrowAndShrink;
                button.MinimumSize = new Size(92, 34);
                button.Padding = new Padding(12, 4, 12, 4);
                button.Margin = new Padding(8, 0, 0, 0);
                actions.Controls.Add(button);
            }

            installButton.Click += delegate { Run(true); };
            uninstallButton.Click += delegate { Run(false); };
            closeButton.DialogResult = DialogResult.Cancel;
            bottom.Controls.Add(actions, 1, 0);
            root.Controls.Add(bottom, 0, 3);

            try { fileLog = new LogWriter(context.LogFile, false); } catch (Exception) { fileLog = null; }
            context.Log = AppendLog;
            context.Error = AppendLog;
            FormClosed += delegate { if (fileLog != null) { fileLog.Dispose(); fileLog = null; } };
            FormClosing += delegate (object sender, FormClosingEventArgs e)
            {
                if (!busy) return;
                DialogResult answer = MessageBox.Show(this,
                    "安装/卸载还在进行。现在中断并关闭吗？\r\n\r\n中断可能留下未完成的 profile，重新运行 setup.exe 会自动修复。",
                    "正在安装", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2);
                if (answer != DialogResult.Yes) { e.Cancel = true; return; }
                Runner.Cancel();
            };
            Load += delegate { Detect(); };
        }

        private void AppendLog(string text)
        {
            if (InvokeRequired) { BeginInvoke((Action)delegate { AppendLog(text); }); return; }
            logBox.AppendText(text + Environment.NewLine);
            if (fileLog != null) fileLog.Write(text);
        }

        private void Detect()
        {
            context.DshExe = Locator.FindDshExe();
            dshLabel.Text = "DSH: " + (context.DshExe ?? "未找到（可手动选择）");
            profileLabel.Text = "配置档案: " + context.Profile + "  →  " + context.ProfileDir;
            if (context.DshExe == null)
            {
                AppendLog("没有自动找到 DSH NEXT.exe。请点「安装」选择它的位置。");
            }
        }

        private void Run(bool install)
        {
            if (install && context.DshExe == null && !ChooseDsh()) return;
            if (!install && context.DshExe == null && !ChooseDsh()) return;

            if (!install)
            {
                DialogResult answer = MessageBox.Show(this,
                    "将从 DSH 配置档案中移除 dsh-screen-control，并删除已解压的插件文件。\r\n继续？",
                    "卸载", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2);
                if (answer != DialogResult.Yes) return;
            }

            SetBusy(true);
            bool ok = false;
            Thread worker = new Thread(delegate ()
            {
                try { ok = install ? Operations.Install(context) : Operations.Uninstall(context); }
                catch (Exception error) { context.Error("意外错误: " + error.Message); }
                finally
                {
                    try { BeginInvoke((Action)delegate
                    {
                        SetBusy(false);
                        if (!ok) return;
                        if (install) OfferRestart();
                        else MessageBox.Show(this, "已卸载。重启 DSH 后生效。", "完成", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    }); } catch (Exception) { /* 窗口已关闭，进程正在退出 */ }
                }
            });
            worker.IsBackground = true;
            worker.Start();
        }

        private void SetBusy(bool value)
        {
            busy = value;
            installButton.Enabled = !value;
            uninstallButton.Enabled = !value;
            closeButton.Enabled = !value;
        }

        private bool ChooseDsh()
        {
            using (OpenFileDialog dialog = new OpenFileDialog())
            {
                dialog.Title = "选择 DSH NEXT.exe";
                dialog.Filter = "DSH NEXT (DSH NEXT.exe)|DSH NEXT.exe|可执行文件 (*.exe)|*.exe";
                if (dialog.ShowDialog(this) != DialogResult.OK) return false;
                context.DshExe = dialog.FileName;
                DetectIfChosen();
                return true;
            }
        }

        private void DetectIfChosen()
        {
            dshLabel.Text = "DSH: " + context.DshExe;
            AppendLog("使用指定的 DSH: " + context.DshExe);
        }

        /** A freshly installed bundle only loads on the next host start. */
        private void OfferRestart()
        {
            bool running = context.DshExe != null && Operations.IsDshRunning(context.DshExe);
            if (!running)
            {
                if (launchBox.Checked) LaunchDsh();
                MessageBox.Show(this,
                    "安装完成（依赖与 bundle 列表均已确认）。\r\n\r\n新开一个会话说「看看我的屏幕」即可。\r\n重启后请不要在插件页切换本插件。",
                    "完成", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            DialogResult answer = MessageBox.Show(this,
                "安装完成（依赖与 bundle 列表均已确认）。\r\n\r\nDSH 正在运行，必须重启才会加载插件。现在重启吗？",
                "需要重启 DSH", MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button1);
            if (answer != DialogResult.Yes)
            {
                MessageBox.Show(this,
                    "请稍后手动完全退出 DSH 再打开。\r\n重启后请不要在插件页切换本插件，否则会与正式那一行重复。",
                    "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            if (!Operations.RestartDsh(context))
                MessageBox.Show(this, "没有自动重启成功。请手动完全退出 DSH 再打开。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }

        private void LaunchDsh()
        {
            if (Operations.StartDsh(context)) AppendLog("已启动 DSH。");
        }
    }

    /// <summary>无界面模式下的日志：UTF-8（带 BOM）、逐行 flush，同时尽量回显到控制台。</summary>
    internal sealed class LogWriter : IDisposable
    {
        private readonly StreamWriter writer;

        internal LogWriter(string path, bool echo)
        {
            string directory = Path.GetDirectoryName(path);
            if (!String.IsNullOrEmpty(directory)) Directory.CreateDirectory(directory);
            writer = new StreamWriter(new FileStream(path, FileMode.Create, FileAccess.Write, FileShare.Read), new UTF8Encoding(true));
            writer.AutoFlush = true;
            Echo = echo;
        }

        internal bool Echo { get; private set; }

        internal void Write(string line)
        {
            try { writer.WriteLine(line); } catch (Exception) { }
            if (!Echo) return;
            try { Console.WriteLine(line); } catch (Exception) { /* winexe 没有控制台 */ }
        }

        public void Dispose()
        {
            try { writer.Dispose(); } catch (Exception) { }
        }
    }

    internal static class Program
    {
        [STAThread]
        private static int Main(string[] argv)
        {
            SetupContext context = new SetupContext();
            bool help = false;

            for (int index = 0; index < argv.Length; index++)
            {
                string argument = argv[index];
                switch (argument.ToLowerInvariant())
                {
                    case "/silent":
                    case "-silent":
                    case "--silent":
                        context.Silent = true;
                        break;
                    case "/uninstall":
                    case "-uninstall":
                    case "--uninstall":
                        context.Uninstall = true;
                        break;
                    case "/no-launch":
                        context.NoLaunch = true;
                        break;
                    case "/relaunch":
                        context.Relaunch = true;
                        break;
                    case "/force":
                        context.Force = true;
                        break;
                    case "/profile":
                        if (index + 1 < argv.Length) context.Profile = argv[++index];
                        break;
                    case "/dsh":
                        if (index + 1 < argv.Length) context.DshExe = argv[++index];
                        break;
                    case "/home":
                        if (index + 1 < argv.Length) context.Home = argv[++index];
                        break;
                    case "/?":
                    case "/help":
                    case "-h":
                    case "--help":
                        help = true;
                        break;
                }
            }

            if (help)
            {
                MessageBox.Show(
                    "用法: setup.exe [选项]\r\n\r\n" +
                    "  /silent            不显示界面，写日志并返回退出码\r\n" +
                    "  /uninstall         卸载插件\r\n" +
                    "  /profile <名字>    目标配置档案（默认 desktop）\r\n" +
                    "  /dsh <路径>        指定 DSH NEXT.exe\r\n" +
                    "  /home <目录>       指定 DSH home（默认 %USERPROFILE%\\.dsh）\r\n" +
                    "  /force            强制重装（版本相同也移除后重装）\r\n" +
                    "  /relaunch          安装完成后重启 DSH（需先退出当前实例）\r\n" +
                    "  /no-launch         安装后不启动 DSH",
                    "AIPC Harness 安装程序");
                return 0;
            }

            if (context.Silent)
            {
                // 逐行落盘：即使中途崩溃或挂起，日志也能说明停在哪一步。
                using (LogWriter writer = new LogWriter(context.LogFile, true))
                {
                    context.Log = writer.Write;
                    context.Error = delegate (string line) { writer.Write("错误: " + line); };
                    bool ok;
                    try { ok = context.Uninstall ? Operations.Uninstall(context) : Operations.Install(context); }
                    catch (Exception error) { context.Error("意外错误: " + error.ToString()); ok = false; }
                    if (ok && context.Relaunch && !context.Uninstall)
                    {
                        if (context.DshExe != null && Operations.IsDshRunning(context.DshExe)) Operations.RestartDsh(context);
                        else if (context.DshExe != null && !context.NoLaunch)
                            Operations.StartDsh(context);
                    }
                    writer.Write(ok ? "完成。" : "失败。");
                    return ok ? 0 : 1;
                }
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new MainForm());
            return 0;
        }
    }
}

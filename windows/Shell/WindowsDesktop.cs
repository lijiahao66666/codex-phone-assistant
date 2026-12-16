using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32;

namespace CodexPhone;

// Only pair the desktop executable with a CLI from its own installation.
// Do not guess between multiple installations or override a custom CODEX_BIN.
internal sealed record WindowsDesktop(string Exe, string Cli, string PipeName)
{
    private static readonly StringComparer Paths = StringComparer.OrdinalIgnoreCase;
    private static readonly string[] Names = ["Codex", "ChatGPT"];

    internal static (string Exe, string Cli)? Resolve(string? path)
    {
        if (string.IsNullOrWhiteSpace(path) || !Path.IsPathFullyQualified(path) ||
            !Names.Any(name => Paths.Equals(Path.GetFileName(path), name + ".exe")) || !File.Exists(path)) return null;
        var resources = Path.Combine(Path.GetDirectoryName(path)!, "resources");
        if (!File.Exists(Path.Combine(resources, "app.asar"))) return null;
        string[] paths = [Path.Combine(resources, "codex-cli", "bin", "codex.exe"),
            Path.Combine(resources, "codex.exe"), Path.Combine(resources, "app.asar.unpacked", "codex.exe")];
        var cli = paths.FirstOrDefault(File.Exists);
        return cli == null ? null : (path, cli);
    }

    private static List<string> Running()
    {
        var result = new HashSet<string>(Paths);
        using var self = Process.GetCurrentProcess();
        foreach (var name in Names)
            foreach (var process in Process.GetProcessesByName(name))
                using (process) {
                    try {
                        if (process.SessionId == self.SessionId && Resolve(process.MainModule?.FileName) is { } hit)
                            result.Add(hit.Exe);
                    } catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception or NotSupportedException) {}
                }
        return result.ToList();
    }

    private static IEnumerable<string> Installed()
    {
        var roots = new List<string>();
        foreach (string name in Names) {
            roots.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", name));
            roots.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), name));
        }
        try {
            // Read current-user Store registrations, including installs on other drives.
            var script = "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); " +
                "Get-AppxPackage -Name 'OpenAI.*' | Where-Object { $_.Name -in 'OpenAI.Codex','OpenAI.ChatGPT','OpenAI.ChatGPT-Desktop' } | Select-Object -ExpandProperty InstallLocation";
            var info = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe")) {
                CreateNoWindow = true, UseShellExecute = false, RedirectStandardOutput = true,
                RedirectStandardError = true, StandardOutputEncoding = Encoding.UTF8
            };
            foreach (var arg in new[] { "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script }) info.ArgumentList.Add(arg);
            using var ps = Process.Start(info);
            if (ps != null) {
                var lines = ps.StandardOutput.ReadToEndAsync();
                _ = ps.StandardError.ReadToEndAsync();
                if (!ps.WaitForExit(4500)) ps.Kill();
                else if (ps.ExitCode == 0) {
                    foreach (string dir in lines.GetAwaiter().GetResult().Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries)) {
                        if (!Path.IsPathFullyQualified(dir)) continue;
                        roots.Add(dir);
                        roots.Add(Path.Combine(dir, "app"));
                    }
                }
            }
        } catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception or IOException) {}
        return roots.SelectMany(root => Names.Select(name => Path.Combine(root, name + ".exe")))
            .Where(path => Resolve(path) != null).Distinct(Paths);
    }

    public static WindowsDesktop? Find()
    {
        try {
            var running = Running();
            var candidates = running.Count == 0 ? Installed().ToList() : running;
            if (candidates.Count != 1 || Resolve(candidates[0]) is not { } target) return null;
            var configured = Environment.GetEnvironmentVariable("CODEX_BIN");
            if (!string.IsNullOrEmpty(configured) && !Paths.Equals(configured, target.Cli)) return null;
            using var key = Registry.CurrentUser.CreateSubKey(@"Software\codex-phone-assistant");
            var slot = "DesktopPipe-" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(target.Exe.ToUpperInvariant())))[..16];
            if (!Guid.TryParseExact(key.GetValue(slot) as string, "N", out var id)) {
                id = Guid.NewGuid();
                key.SetValue(slot, id.ToString("N"));
            }
            return new(target.Exe, target.Cli, "codex-phone-" + id.ToString("N"));
        } catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception) {
            return null;
        }
    }

    internal void Configure(ProcessStartInfo info)
    {
        info.Environment["CODEX_BIN"] = Cli;
        info.Environment["CODEX_PHONE_WINDOWS_DESKTOP_EXE"] = Exe;
        info.Environment["CODEX_PHONE_WINDOWS_PIPE"] = PipeName;
    }

    public void Open()
    {
        if (Running().Count != 0) throw new InvalidOperationException("请先保存工作并从托盘完全退出桌面端，再点击打开。手机助手不会自动退出桌面端。");
        var bridge = Path.Combine(AppContext.BaseDirectory, "codex-phone-cli.exe");
        if (Resolve(Exe) is not { } target || !Paths.Equals(target.Cli, Cli) || !File.Exists(bridge))
            throw new InvalidOperationException("桌面程序已更改，请重新启动手机助手。");
        var start = new ProcessStartInfo(Exe) { UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(Exe)! };
        start.Environment["CODEX_CLI_PATH"] = bridge;
        start.Environment["CODEX_PHONE_WINDOWS_PIPE"] = PipeName;
        start.Environment["CODEX_PHONE_REAL_CLI"] = Cli;
        using var desktop = Process.Start(start) ?? throw new InvalidOperationException("无法启动桌面端。");
    }
}

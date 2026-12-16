using System.Diagnostics;
using System.IO.Pipes;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32;

namespace CodexPhone;

// Runs only in the separate CLI apphost launched by Desktop. Desktop owns the
// lifetime of the real CLI. Disconnecting the phone releases only its subscriber.
internal sealed class SharedCli(Func<int, int, int, bool> verifyPeer)
{
    private static readonly UTF8Encoding Utf8 = new(false, true);

    internal static bool IsServer(string[] args) => TryServerArgs(args, out _);

    // Desktop can select stdio explicitly. Replace only that transport for
    // sharing, leaving non-stdio listeners, startup probes and auth untouched.
    private static bool TryServerArgs(string[] args, out string[] normalized)
    {
        normalized = args;
        int i = 0;
        while (i < args.Length && args[i] != "app-server") {
            string flag = args[i++];
            if (flag is "-c" or "--config" or "--enable" or "--disable") i++;
            else if (!flag.StartsWith("--config=", StringComparison.Ordinal)
                     && !flag.StartsWith("--enable=", StringComparison.Ordinal)
                     && !flag.StartsWith("--disable=", StringComparison.Ordinal)) return false;
        }
        if (i >= args.Length) return false;
        if (++i < args.Length && !args[i].StartsWith('-')) return false;
        int position = -1, count = 0;
        for (; i < args.Length; i++) {
            string arg = args[i];
            if (arg is "-c" or "--config" or "--enable" or "--disable" or "--cloud-skills-snapshot" or "--code-mode-host") {
                if (++i >= args.Length) return false;
                continue;
            }
            if (arg.StartsWith("--startup-", StringComparison.Ordinal) || arg.StartsWith("--ws-", StringComparison.Ordinal)
                || arg is "--print-startup-config" or "--help" or "-h" or "--version" or "-V" or "--"
                    or "daemon" or "proxy" or "generate-ts" or "generate-json-schema" or "help") return false;
            if (arg != "--stdio" && arg != "--listen" && !arg.StartsWith("--listen=", StringComparison.Ordinal)) continue;
            if (position >= 0) return false;
            position = i;
            if (arg == "--listen") {
                if (++i >= args.Length || args[i] != "stdio://") return false;
            } else if (arg != "--stdio" && arg != "--listen=stdio://") return false;
            count = i - position + 1;
        }
        if (position >= 0) normalized = [..args[..position], ..args[(position + count)..]];
        return true;
    }

    // This is a UI hint only. Never persist CLI arguments, endpoints or errors.
    private static void ReportBridge(string name, string state)
    {
        if (!OperatingSystem.IsWindows()) return;
        try {
            using var key = Registry.CurrentUser.CreateSubKey(@"Software\codex-phone-assistant");
            key.SetValue("SharedBridge-" + name, $"{DateTimeOffset.UtcNow.ToUnixTimeSeconds()}:{state}");
        } catch (Exception e) when (e is UnauthorizedAccessException or IOException or System.Security.SecurityException) { }
    }

    internal static Task<int> RunAsync(string[] args) => new SharedCli(OwnsConnection).RunCoreAsync(args);

    internal async Task<int> RunCoreAsync(string[] args)
    {
        string? cli = Environment.GetEnvironmentVariable("CODEX_PHONE_REAL_CLI");
        string? name = Environment.GetEnvironmentVariable("CODEX_PHONE_WINDOWS_PIPE");
        if (string.IsNullOrEmpty(cli) || !Path.IsPathFullyQualified(cli) || !File.Exists(cli)
            || !string.Equals(Path.GetFileName(cli), "codex.exe", StringComparison.OrdinalIgnoreCase)) return 1;
        var start = new ProcessStartInfo(cli) {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
            RedirectStandardOutput = true, RedirectStandardError = true
        };
        foreach (var key in new[] { "CODEX_CLI_PATH", "CODEX_PHONE_REAL_CLI", "CODEX_PHONE_WINDOWS_PIPE", "CODEX_PHONE_SHARED_DIR" })
            start.Environment.Remove(key);
        start.Environment["CODEX_APP_RUNTIME_CLI_PATH"] = cli;
        try {
            if (TryServerArgs(args, out var normalized) && name != null && Regex.IsMatch(name, @"\Acodex-phone-[0-9a-f]{32}\z")) {
                foreach (var arg in normalized) start.ArgumentList.Add(arg);
                int? status = await ServeAsync(start, name);
                if (status != null) return status.Value;
                start.ArgumentList.Clear();
            }
            // Keep raw bytes intact for version, authentication and ordinary CLI probes.
            foreach (var arg in args) start.ArgumentList.Add(arg);
            using var child = Process.Start(start) ?? throw new IOException();
            _ = Task.Run(async () => {
                try { await Console.OpenStandardInput().CopyToAsync(child.StandardInput.BaseStream); }
                catch (IOException) { }
                finally { child.StandardInput.Close(); }
            });
            await Task.WhenAll(child.WaitForExitAsync(),
                child.StandardOutput.BaseStream.CopyToAsync(Console.OpenStandardOutput()),
                child.StandardError.BaseStream.CopyToAsync(Console.OpenStandardError()));
            return child.ExitCode;
        } catch { return 1; }
    }

    // Return null only while the original stdio input is untouched. A later
    // error cannot safely be retried against a different server.
    private async Task<int?> ServeAsync(ProcessStartInfo start, string name)
    {
        string token = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
        string digest = Convert.ToHexString(SHA256.HashData(Utf8.GetBytes(token))).ToLowerInvariant();
        foreach (string arg in new[] { "--listen", "ws://127.0.0.1:0", "--ws-auth", "capability-token", "--ws-token-sha256", digest })
            start.ArgumentList.Add(arg);
        using var session = new CancellationTokenSource();
        Process? server = null;
        bool consumed = false;
        try {
            using var pipe = new NamedPipeServerStream(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte,
                PipeOptions.CurrentUserOnly | PipeOptions.Asynchronous);
            ReportBridge(name, "starting");
            server = Process.Start(start) ?? throw new IOException();
            _ = server.StandardOutput.BaseStream.CopyToAsync(Stream.Null);
            var port = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
            _ = ReadEndpointAsync(server.StandardError, port);
            int number = await port.Task.WaitAsync(TimeSpan.FromSeconds(6));
            var url = new Uri($"ws://127.0.0.1:{number}/rpc");
            using var desktop = await ConnectAsync(server, url, token, session.Token);
            ReportBridge(name, "ready");
            consumed = true;
            _ = ServePhoneAsync(pipe, server, url, token, session.Token);
            var desktopDone = BridgeAsync(desktop, Console.OpenStandardInput(), Console.OpenStandardOutput(), session.Token);
            var exited = server.WaitForExitAsync();
            if (await Task.WhenAny(exited, desktopDone) == exited) return server.ExitCode;
            await desktopDone;
            return 0;
        } catch {
            if (!consumed) ReportBridge(name, "fallback");
            return consumed ? 1 : null;
        }
        finally {
            session.Cancel();
            if (server != null) {
                using (server) {
                    if (!server.HasExited) {
                        try { server.Kill(); } catch (InvalidOperationException) when (server.HasExited) { }
                        await server.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(3));
                    }
                }
            }
        }
    }

    private static async Task ReadEndpointAsync(StreamReader errors, TaskCompletionSource<int> port)
    {
        try {
            while (await errors.ReadLineAsync() is string line) {
                if (port.Task.IsCompleted) continue;
                var match = Regex.Match(line.Trim(), @"^listening on:\s+ws://127\.0\.0\.1:([1-9][0-9]{0,4})/?$");
                if (match.Success && int.TryParse(match.Groups[1].Value, out int n) && n <= 65535)
                    port.TrySetResult(n);
            }
        } catch (IOException) { }
        finally { port.TrySetException(new IOException("No shared endpoint")); }
    }

    private async Task ServePhoneAsync(NamedPipeServerStream pipe, Process server, Uri url,
        string token, CancellationToken stop)
    {
        while (!stop.IsCancellationRequested) {
            bool accepted = false;
            try {
                await pipe.WaitForConnectionAsync(stop);
                accepted = true;
                using var socket = await ConnectAsync(server, url, token, stop);
                await pipe.WriteAsync(Utf8.GetBytes($"{{\"pid\":{server.Id}}}\n"), stop);
                await BridgeAsync(socket, pipe, pipe, stop);
            } catch (Exception) when (!stop.IsCancellationRequested) {
                // The phone may have exited during the handshake or a reply.
                await Task.Delay(100, stop);
            } finally {
                // A client EOF marks a Windows pipe Broken, so IsConnected
                // alone cannot tell us whether Disconnect is required.
                if (accepted && !stop.IsCancellationRequested) pipe.Disconnect();
            }
        }
    }

    private static async Task BridgeAsync(ClientWebSocket socket, Stream input, Stream output, CancellationToken stop)
    {
        using var link = CancellationTokenSource.CreateLinkedTokenSource(stop);
        async Task SendAsync()
        {
            using var reader = new StreamReader(input, Utf8, false, 16384, leaveOpen: true);
            while (await reader.ReadLineAsync(link.Token) is string line) {
                if (!string.IsNullOrWhiteSpace(line))
                    await socket.SendAsync(Utf8.GetBytes(line), WebSocketMessageType.Text, true, link.Token);
            }
        }
        async Task ReceiveAsync()
        {
            var buffer = new byte[65536];
            while (true) {
                var frame = await socket.ReceiveAsync(buffer.AsMemory(), link.Token);
                if (frame.MessageType == WebSocketMessageType.Close) return;
                if (frame.MessageType != WebSocketMessageType.Text) throw new InvalidDataException();
                await output.WriteAsync(buffer.AsMemory(0, frame.Count), link.Token);
                if (frame.EndOfMessage) {
                    await output.WriteAsync("\n"u8.ToArray(), link.Token);
                    await output.FlushAsync(link.Token);
                }
            }
        }
        // Windows standard handles can block a thread even for an async read.
        Task send = Task.Run(SendAsync), receive = ReceiveAsync();
        try { await await Task.WhenAny(send, receive); }
        finally {
            link.Cancel();
            socket.Abort();
            // Never leave a pending read or write on the next pipe connection.
            if (input is NamedPipeServerStream) {
                try { await Task.WhenAll(send, receive); } catch (Exception) when (link.IsCancellationRequested) { }
            }
        }
    }

    private async Task<ClientWebSocket> ConnectAsync(Process server, Uri url, string token, CancellationToken stop)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(stop);
        timeout.CancelAfter(TimeSpan.FromSeconds(3));
        using var handler = new SocketsHttpHandler {
            UseProxy = false, AllowAutoRedirect = false,
            ConnectCallback = async (_, ct) => {
                var tcp = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
                try {
                    await tcp.ConnectAsync(IPAddress.Loopback, url.Port, ct);
                    // Verify the accepted TCP connection before exposing the
                    // capability. A stale port or PID alone is not an identity.
                    // TCP ownership may become visible just after connect. Retry
                    // the check on this socket only, before sending any bytes.
                    int clientPort = ((IPEndPoint)tcp.LocalEndPoint!).Port;
                    for (int attempt = 0; ; attempt++) {
                        if (server.HasExited) throw new IOException("Shared server exited");
                        if (verifyPeer(server.Id, url.Port, clientPort)) break;
                        if (attempt == 5) throw new IOException("Unverified shared server");
                        await Task.Delay(40, ct);
                    }
                    if (server.HasExited) throw new IOException("Shared server exited");
                    return new NetworkStream(tcp, ownsSocket: true);
                } catch { tcp.Dispose(); throw; }
            }
        };
        using var http = new HttpMessageInvoker(handler, disposeHandler: false);
        var socket = new ClientWebSocket();
        socket.Options.SetRequestHeader("Authorization", "Bearer " + token);
        try {
            await socket.ConnectAsync(url, http, timeout.Token);
            if (server.HasExited) throw new IOException();
            return socket;
        } catch { socket.Dispose(); throw; }
    }

    [DllImport("iphlpapi.dll")]
    private static extern uint GetExtendedTcpTable(IntPtr buffer, ref int size, bool sort,
        int family, int tableClass, int reserved);

    private static bool OwnsConnection(int pid, int serverPort, int clientPort)
    {
        const int ipv4 = 2, ownerPidConnections = 4, rowSize = 24;
        const uint insufficientBuffer = 122;
        int size = 0;
        if (GetExtendedTcpTable(IntPtr.Zero, ref size, false, ipv4, ownerPidConnections, 0) != insufficientBuffer) return false;
        for (int attempt = 0; attempt < 3 && size >= 4 && size <= 16 * 1024 * 1024; attempt++) {
            IntPtr table = Marshal.AllocHGlobal(size);
            try {
                uint result = GetExtendedTcpTable(table, ref size, false, ipv4, ownerPidConnections, 0);
                if (result == insufficientBuffer) continue;
                if (result != 0) return false;
                int count = Marshal.ReadInt32(table);
                if (count < 0 || count > (size - 4) / rowSize) return false;
                for (int i = 0; i < count; i++) {
                    IntPtr row = table + 4 + i * rowSize;
                    if (MatchesRow(row, pid, serverPort, clientPort)) return true;
                }
                return false;
            } finally { Marshal.FreeHGlobal(table); }
        }
        return false;
    }

    internal static bool MatchesRow(IntPtr row, int pid, int serverPort, int clientPort)
    {
        // MIB_TCPROW_OWNER_PID has six DWORD fields. Addresses and the low
        // two bytes of each port are in network byte order.
        static int Port(IntPtr row, int offset) => Marshal.ReadByte(row, offset) * 256 + Marshal.ReadByte(row, offset + 1);
        const int loopback = 0x0100007f, established = 5;
        return Marshal.ReadInt32(row) == established && Marshal.ReadInt32(row, 20) == pid
            && Marshal.ReadInt32(row, 4) == loopback && Port(row, 8) == serverPort
            && Marshal.ReadInt32(row, 12) == loopback && Port(row, 16) == clientPort;
    }
}

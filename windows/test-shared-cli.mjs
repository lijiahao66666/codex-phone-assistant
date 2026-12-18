// Run with an installed .NET 8 SDK and a queue-capable bundled CLI:
// CODEX_PHONE_TEST_BIN=/absolute/path/to/codex node --test windows/test-shared-cli.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { connect } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { connectWindowsDesktop } from '../src/desktop/windows-shared.mjs';

const cli = process.env.CODEX_PHONE_TEST_BIN;
const win = process.platform === 'win32';

test('shared CLI accepts a desktop and two sequential subscribers in an empty home', {
  skip: !cli && 'Set CODEX_PHONE_TEST_BIN for an isolated CLI test', timeout: 120000,
}, async t => {
  assert.ok(isAbsolute(cli));
  if (win) assert.equal(basename(cli).toLowerCase(), 'codex.exe');
  const root = await mkdtemp(join(win ? tmpdir() : '/tmp', 'cpa-'));
  const home = join(root, 'home');
  await mkdir(home);
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  await copyFile(new URL('./Shell/WindowsDesktop.cs', import.meta.url), join(root, 'WindowsDesktop.cs'));
  await copyFile(new URL('./Shell/DesktopSharing.cs', import.meta.url), join(root, 'DesktopSharing.cs'));
  await copyFile(new URL('./tests/DesktopSharingChecks.cs', import.meta.url), join(root, 'DesktopSharingChecks.cs'));
  await copyFile(new URL('./Shell/SharedCli.cs', import.meta.url), join(root, 'SharedCli.cs'));
  await writeFile(join(root, 'Test.csproj'), `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup>
    <TargetFramework>net8.0</TargetFramework><OutputType>Exe</OutputType>
    <ImplicitUsings>enable</ImplicitUsings><Nullable>enable</Nullable><NuGetAudit>false</NuGetAudit>
  </PropertyGroup></Project>`);
  await writeFile(join(root, 'Program.cs'), `
using CodexPhone;
using System.Runtime.InteropServices;
DesktopSharingChecks.Run();
if (!SharedCli.IsServer(["--config", "x=y", "app-server", "--analytics-default-enabled"])) return 2;
foreach (string[] stdio in new string[][] { ["--stdio"], ["--listen=stdio://"], ["--listen", "stdio://"] })
    if (!SharedCli.IsServer(["app-server", ..stdio, "--analytics-default-enabled"])) return 5;
if (SharedCli.IsServer(["app-server", "--listen", "ws://127.0.0.1:1"]) ||
    SharedCli.IsServer(["app-server", "--stdio", "--listen", "off"]) ||
    SharedCli.IsServer(["app-server", "--listen", "stdio://", "--startup-oauth"])) return 6;
foreach (string option in new[] {"--startup-oauth", "--listen=off", "proxy", "--help", "--ws-auth", "--listen"})
    if (SharedCli.IsServer(["app-server", option])) return 3;
byte[] row = [5,0,0,0, 127,0,0,1, 1,2,0,0, 127,0,0,1, 255,254,0,0, 77,0,0,0];
var ptr = Marshal.AllocHGlobal(row.Length);
try {
    Marshal.Copy(row, 0, ptr, row.Length);
    if (!SharedCli.MatchesRow(ptr,77,258,65534) || SharedCli.MatchesRow(ptr,76,258,65534)
        || SharedCli.MatchesRow(ptr,77,65534,258)) return 4;
} finally { Marshal.FreeHGlobal(ptr); }
// Only Windows has iphlpapi.dll. All platforms still check server/diagnostics PID.
int checks = 0;
if (Environment.GetEnvironmentVariable("CHECK_FAILED") == "1")
    return await new SharedCli((_, _, _) => false).RunCoreAsync(args);
return OperatingSystem.IsWindows() ? await SharedCli.RunAsync(args)
    : await new SharedCli((pid, server, client) => ++checks >= 3 && pid > 1 && server != client).RunCoreAsync(args);
`);
  const dotnet = process.env.DOTNET_HOST_PATH || 'dotnet';
  execFileSync(dotnet, ['build', '-v:q'], { cwd: root, timeout: 60000 });
  const binary = win ? cli : join(root, 'codex.exe');
  if (!win) await symlink(cli, binary);
  const pipe = 'codex-phone-' + randomUUID().replaceAll('-', '');
  const env = { HOME: home, USERPROFILE: home, CODEX_HOME: home, TMPDIR: home, TMP: home, TEMP: home,
    CODEX_PHONE_WINDOWS_PIPE: pipe, CODEX_PHONE_REAL_CLI: binary,
    LOG_FORMAT: 'json', RUST_LOG: 'warn', CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'Codex Desktop',
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: 'localhost,127.0.0.1' };
  if (win) {
    env.LOCALAPPDATA = join(home, 'AppData', 'Local');
    env.APPDATA = join(home, 'AppData', 'Roaming');
    for (const dir of [env.LOCALAPPDATA, env.APPDATA]) await mkdir(dir, { recursive: true });
  }
  for (const name of ['PATH', 'SystemRoot', 'SystemDrive', 'windir', 'COMSPEC', 'DOTNET_ROOT'])
    if (process.env[name]) env[name] = process.env[name];
  const args = [join(root, 'bin/Debug/net8.0/Test.dll'),
    '-c', 'check_for_update_on_startup=false', '-c', 'analytics.enabled=false',
    '-c', 'cli_auth_credentials_store="file"', '-c', 'features.code_mode_host=true', 'app-server', '--stdio'];
  const packaged = win && process.env.CODEX_PHONE_PACKAGED_BRIDGE;
  if (packaged) {
    assert.equal(basename(packaged), 'codex-phone-cli.exe');
    t.diagnostic('Starting installed Windows CLI bridge');
  }
  const child = spawn(packaged || dotnet, packaged ? args.slice(1) : args, { cwd: home, env });
  const exit = once(child, 'exit');
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params) {
    child.stdin.write(JSON.stringify({ id: ++id, method, params }) + '\n');
    for (;;) {
      const { value, done } = await lines.next();
      assert.equal(done, false, `bridge closed${stderr ? `: ${stderr}` : ''}`);
      const message = JSON.parse(value);
      if (message.id === id) { assert.ok(message.result, method); return message.result; }
    }
  }
  await rpc('initialize', { clientInfo: { name: 'desktop-test', version: '1' }, capabilities: { experimentalApi: true } });
  child.stdin.write('{"method":"initialized","params":{}}\n');
  const pid = (await rpc('server/diagnostics', {})).process.id;
  const dial = win ? connect : () => connect(join(home, 'CoreFxPipe_' + pipe));
  for (let i = 0; i < 2; i++) {
    const phone = await connectWindowsDesktop(pipe, { dial });
    try {
      assert.equal((await phone.request('server/diagnostics', {})).process.id, pid);
      assert.deepEqual((await phone.request('thread/loaded/list', { limit: 1 })).data, []);
    } finally { await phone.close(); }
    await wait(150);
    assert.equal((await rpc('server/diagnostics', {})).process.id, pid);
  }
  // A shared bridge owns the CLI's stdio writer. Closing stdin immediately
  // after the second subscriber can race the final diagnostics response on
  // Windows, so wait for the process to report a clean idle round first.
  await wait(250);
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);

  // An unverifiable listener must never receive Desktop data. Start a new
  // child with the original stdio settings, and serve the untouched input.
  const fallback = spawn(dotnet, args, { cwd: home, env: { ...env, CHECK_FAILED: '1' } });
  const stopped = once(fallback, 'exit');
  t.after(() => { if (fallback.exitCode === null) fallback.kill(); });
  fallback.stderr.resume();
  const response = createInterface({ input: fallback.stdout })[Symbol.asyncIterator]();
  fallback.stdin.write(JSON.stringify({ id: 123, method: 'initialize',
    params: { clientInfo: { name: 'desktop-fallback-test', version: '1' } } }) + '\n');
  let reply;
  do {
    const item = await response.next();
    assert.equal(item.done, false, 'no response after stdio fallback');
    reply = JSON.parse(item.value);
  } while (reply.id !== 123);
  assert.ok(reply.result);
  await assert.rejects(connectWindowsDesktop(pipe, { dial }));
  fallback.stdin.end();
  assert.deepEqual(await stopped, [0, null]);
});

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
  skip: !cli && 'Set CODEX_PHONE_TEST_BIN for an isolated CLI test', timeout: 45000,
}, async t => {
  assert.ok(isAbsolute(cli));
  if (win) assert.equal(basename(cli).toLowerCase(), 'codex.exe');
  const root = await mkdtemp(join(win ? tmpdir() : '/tmp', 'cpa-'));
  const home = join(root, 'home');
  await mkdir(home);
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  await copyFile(new URL('./Shell/SharedCli.cs', import.meta.url), join(root, 'SharedCli.cs'));
  await writeFile(join(root, 'Test.csproj'), `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup>
    <TargetFramework>net8.0</TargetFramework><OutputType>Exe</OutputType>
    <ImplicitUsings>enable</ImplicitUsings><Nullable>enable</Nullable><NuGetAudit>false</NuGetAudit>
  </PropertyGroup></Project>`);
  await writeFile(join(root, 'Program.cs'), `
using CodexPhone;
using System.Runtime.InteropServices;
if (!SharedCli.IsServer(["--config", "x=y", "app-server", "--analytics-default-enabled"])) return 2;
foreach (string option in new[] {"--stdio", "--startup-oauth", "--listen=off", "proxy", "--help"})
    if (SharedCli.IsServer(["app-server", option])) return 3;
byte[] row = [5,0,0,0, 127,0,0,1, 1,2,0,0, 127,0,0,1, 255,254,0,0, 77,0,0,0];
var ptr = Marshal.AllocHGlobal(row.Length);
try {
    Marshal.Copy(row, 0, ptr, row.Length);
    if (!SharedCli.MatchesRow(ptr,77,258,65534) || SharedCli.MatchesRow(ptr,76,258,65534)
        || SharedCli.MatchesRow(ptr,77,65534,258)) return 4;
} finally { Marshal.FreeHGlobal(ptr); }
// Only Windows has iphlpapi.dll. All platforms still check server/diagnostics PID.
return OperatingSystem.IsWindows() ? await SharedCli.RunAsync(args)
    : await new SharedCli((pid, server, client) => pid > 1 && server != client).RunCoreAsync(args);
`);
  const dotnet = process.env.DOTNET_HOST_PATH || 'dotnet';
  execFileSync(dotnet, ['build', '-v:q'], { cwd: root, timeout: 30000 });
  const binary = win ? cli : join(root, 'codex.exe');
  if (!win) await symlink(cli, binary);
  const pipe = 'codex-phone-' + randomUUID().replaceAll('-', '');
  const env = { HOME: home, USERPROFILE: home, CODEX_HOME: home, TMPDIR: home, TMP: home, TEMP: home,
    CODEX_PHONE_WINDOWS_PIPE: pipe, CODEX_PHONE_REAL_CLI: binary,
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: 'localhost,127.0.0.1' };
  for (const name of ['PATH', 'SystemRoot', 'DOTNET_ROOT'])
    if (process.env[name]) env[name] = process.env[name];
  const child = spawn(dotnet, [join(root, 'bin/Debug/net8.0/Test.dll'),
    '-c', 'check_for_update_on_startup=false', '-c', 'analytics.enabled=false',
    '-c', 'cli_auth_credentials_store="file"', 'app-server'], { cwd: home, env });
  const exit = once(child, 'exit');
  t.after(() => { if (child.exitCode === null) child.kill(); });
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params) {
    child.stdin.write(JSON.stringify({ id: ++id, method, params }) + '\n');
    for (;;) {
      const { value, done } = await lines.next();
      assert.equal(done, false, 'bridge closed');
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
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
});

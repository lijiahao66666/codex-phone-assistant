import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export function isolatedSocketPath(dir) {
  return process.platform === 'win32' ? '\\\\.\\pipe\\codex-phone-test-' + randomUUID() : join(dir, 'ipc.sock');
}

// Never inherit account credentials, provider overrides, or live desktop IPC settings.
export function isolatedCliEnv(dir) {
  const env = {
    HOME: dir, USERPROFILE: dir, CODEX_HOME: dir, TEMP: dir, TMP: dir, TMPDIR: dir,
    PHONE_TEST_KEY: 'test', HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1,localhost',
  };
  for (const name of ['PATH', 'SHELL', 'LANG', 'SystemRoot', 'SystemDrive', 'windir', 'COMSPEC', 'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  if (process.platform === 'win32') {
    env.APPDATA = join(dir, 'AppData', 'Roaming');
    env.LOCALAPPDATA = join(dir, 'AppData', 'Local');
    for (const path of [env.APPDATA, env.LOCALAPPDATA]) mkdirSync(path, { recursive: true });
  }
  return env;
}

/**
 * macOS side of the bridge helpers: Terminal windows for sign-ins and the Native Messaging host behind the extension's
 * "Start bridge" button. Node built-ins only; paths and the opener can be passed in, so it is testable anywhere.
 */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { posix } from 'node:path';

export const HOST_NAME = 'com.lecturehelper.bridge';

/** Single-quoted for sh: spaces, $, quotes and & in a path stay literal. */
export const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/**
 * Chrome started from the Dock gives its children only /usr/bin:/bin:..., so node, npm, claude and codex would not be found.
 * The PATH of the setup run is kept, plus the usual install places.
 */
export function macPath({ path = process.env.PATH || '', execPath = process.execPath, home = homedir() } = {}) {
  const dirs = [posix.dirname(execPath), ...path.split(':'), `${home}/.local/bin`, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  return [...new Set(dirs.filter(Boolean))].join(':');
}

/** The script a Terminal window runs. With `statusFile` the exit code is written there, also when the window is closed. */
export function terminalScript(title, command, { path, cwd, statusFile } = {}) {
  return ['#!/bin/bash',
    path ? `export PATH=${shQuote(path)}` : '',
    cwd ? `cd ${shQuote(cwd)} || exit 1` : '',
    `printf '\\033]0;%s\\007' ${shQuote(title)}`,
    ...(statusFile ? ['code=1', `trap 'echo "$code" > ${shQuote(statusFile).replace(/'/g, `'\\''`)}' EXIT`, "trap 'exit 1' HUP INT TERM"] : []),
    command,
    'code=$?',
    'echo',
    "echo 'Finished. You can close this window.'",
    ''].filter((line, i, all) => line || i === all.length - 1).join('\n');
}

/**
 * Open `command` in a new Terminal window (a .command file, so macOS asks for no Automation permission).
 * With `wait` it resolves when the command ended: true for exit code 0.
 */
export async function openMacTerminal(title, command, { cwd, wait = false, path = macPath(), timeout = 15 * 60000, poll = 500,
  opener = (file) => spawn('open', ['-a', 'Terminal', file], { detached: true, stdio: 'ignore' }) } = {}) {
  const dir = mkdtempSync(posix.join(tmpdir().replace(/\\/g, '/'), 'v2s-term-'));
  const file = `${dir}/${title.replace(/[^\w -]/g, '')}.command`;
  const statusFile = wait ? `${dir}/status` : undefined;
  writeFileSync(file, terminalScript(title, command, { path, cwd, statusFile }), { mode: 0o755 });
  chmodSync(file, 0o755);
  const child = opener(file);
  let failed = false;
  child?.on?.('error', () => { failed = true; });
  child?.unref?.();
  if (!wait) return true;
  for (const end = Date.now() + timeout; Date.now() < end && !failed;) {
    await new Promise((r) => setTimeout(r, poll));
    const code = existsSync(statusFile) ? readFileSync(statusFile, 'utf8').trim() : '';
    if (!code) continue;
    rmSync(dir, { recursive: true, force: true });
    return code === '0';
  }
  return false;
}

/** Write the host launcher and Chrome's manifest for it (current user only). Only `extensionId` may use the host. */
export function registerNativeMac(extensionId, { here, home = homedir(), execPath = process.execPath, path = macPath({ execPath, home }) }) {
  const launcher = `${here}/native-host.sh`;
  writeFileSync(launcher, ['#!/bin/bash', `export PATH=${shQuote(path)}`, `exec ${shQuote(execPath)} ${shQuote(`${here}/native-host.mjs`)}`, ''].join('\n'), { mode: 0o755 });
  chmodSync(launcher, 0o755);
  const folder = `${home}/Library/Application Support/Google/Chrome/NativeMessagingHosts`;
  mkdirSync(folder, { recursive: true });
  const manifest = `${folder}/${HOST_NAME}.json`;
  writeFileSync(manifest, JSON.stringify({ name: HOST_NAME, description: 'Starts the Vid2Study bridge', path: launcher, type: 'stdio', allowed_origins: [`chrome-extension://${extensionId}/`] }, null, 2));
  return { launcher, manifest };
}

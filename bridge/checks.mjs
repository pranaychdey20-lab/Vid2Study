/**
 * Environment checks and fixes shared by setup.mjs (terminal) and the bridge's /status + /setup/* endpoints
 * (the Options page button). Every check returns { ok, detail } and never throws.
 */
import { execFile, spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findClaude } from './claude.mjs';
import { codexAuthCommand, codexLoginCheck, findCodex } from './codex.mjs';
import { registerNativeMac } from './mac.mjs';

export const HERE = dirname(fileURLToPath(import.meta.url));
const WIN = process.platform === 'win32';
const MAC = process.platform === 'darwin';
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', shell: WIN, windowsHide: true, ...opts });

export function nodeCheck() {
  const major = Number(process.versions.node.split('.')[0]);
  return { ok: major >= 18, detail: `Node ${process.versions.node}${major >= 18 ? '' : ' (need 18 or newer)'}` };
}

export function playwrightCheck() {
  const ok = existsSync(join(HERE, 'node_modules', 'playwright-core', 'package.json'));
  return { ok, detail: ok ? 'playwright-core installed' : 'playwright-core missing (npm install)' };
}

export function chromePath() {
  const env = process.env;
  const list = WIN
    ? [join(env.PROGRAMFILES || '', 'Google/Chrome/Application/chrome.exe'), join(env['PROGRAMFILES(X86)'] || '', 'Google/Chrome/Application/chrome.exe'), join(env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe')]
    : process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
      : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome'];
  return list.find((f) => existsSync(f)) || null;
}
export function chromeCheck() {
  const p = chromePath();
  return { ok: !!p, detail: p ? 'Google Chrome found' : 'Google Chrome not found' };
}

export function claudeCheck() {
  const bin = findClaude();
  return { ok: !!bin, detail: bin ? 'Claude CLI found' : 'Claude CLI not found' };
}

/** `claude auth status` is free (no model call). */
export function claudeLoginCheck() {
  const bin = findClaude();
  if (!bin) return { ok: false, detail: 'Claude CLI not installed' };
  try {
    const r = spawnSync(bin, ['auth', 'status', '--json'], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
    const j = JSON.parse(r.stdout);
    if (!j.loggedIn) return { ok: false, detail: 'Claude CLI is not signed in' };
    const email = typeof j.email === 'string' ? j.email.trim() : '';
    const organization = typeof j.orgName === 'string' ? j.orgName.trim() : '';
    return { ok: true, detail: `Signed in to Claude (${j.authMethod || 'account'})`,
      ...(email || organization ? { account: { email, organization } } : {}) };
  } catch { return { ok: false, detail: 'Could not read the Claude sign-in status' }; }
}

export async function geminiLoginCheck({ refresh = false, identity = false } = {}) {
  if (!playwrightCheck().ok || !chromeCheck().ok) return { ok: false, detail: 'Needs Chrome and playwright-core first' };
  try {
    const { geminiHttpReady } = await import('./geminihttp.mjs');
    if ((refresh || !identity) && await geminiHttpReady({ refresh }) && !identity) {
      return { ok: true, detail: 'Signed in to Gemini web (fast HTTP path ready)' };
    }
    const { geminiBrowserLoginStatus } = await import('./geminiweb.mjs');
    const status = await geminiBrowserLoginStatus({ identity });
    return { ...status, detail: status.ok ? 'Signed in to Gemini web' : 'Not signed in to Gemini web' };
  } catch (e) { return { ok: false, detail: String(e.message).split('\n')[0] }; }
}

/** All checks. `deep` also opens headless Chrome to verify the Google sign-in (about 10 s). */
export async function status({ deep = false } = {}) {
  const out = { node: nodeCheck(), playwright: playwrightCheck(), chrome: chromeCheck(), claude: claudeCheck(), claudeLogin: claudeLoginCheck() };
  [out.codexLogin, out.geminiLogin, out.ytdlp] = await Promise.all([
    codexLoginCheck(undefined, undefined, { identity: deep }).then(result => ({ ...result, isolated: true })),
    deep ? geminiLoginCheck({ identity: true }) : { ok: null, detail: 'Not checked (use the full check)' },
    ytdlpCheck()
  ]);
  return out;
}

const day = (t) => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
/** yt-dlp (YouTube captions / audio / video without listening): installed? which version? when updated? */
export async function ytdlpCheck() {
  const s = (await import('./youtube.mjs')).ytdlpStatus();
  if (!s.path) return { ok: true, detail: 'not installed yet: downloaded automatically on first YouTube use (or press Update now)' };
  return { ok: true, detail: `${s.version || 'installed'}${s.updatedAt ? `, updated ${day(s.updatedAt)}, next check ${day(s.nextUpdate)}` : ', update pending'} (refreshes itself weekly)` };
}

/** Run a visible command to completion, output inherited (terminal) or discarded (bridge). */
const runLong = (cmd, args, inherit, { shell = WIN, visible = inherit } = {}) => new Promise((resolve) => {
  const c = spawn(cmd, args, { shell, windowsHide: !visible, stdio: inherit ? 'inherit' : 'ignore', cwd: HERE });
  c.on('error', () => resolve(false));
  c.on('close', (code) => resolve(code === 0));
});

let geminiLoginWindow;
const hiddenClaudeAuth = (bin, args, timeout) => new Promise(resolve => {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  execFile(bin, ['auth', ...args], { cwd: HERE, env, windowsHide: true, timeout }, error => resolve(!error));
});

/** Fixes. Each returns { ok, detail }. */
export const fixes = {
  async ytdlp() {
    const y = await import('./youtube.mjs');
    try { await y.ensureYtDlp(); return await y.updateYtDlp(true); } catch (e) { return { ok: false, detail: e.message }; }
  },
  async playwright(inherit = false) {
    const ok = await runLong('npm', ['install', '--no-audit', '--no-fund'], inherit);
    return { ok: ok && playwrightCheck().ok, detail: ok ? 'npm install finished' : 'npm install failed' };
  },
  async claude(inherit = false) {
    const ok = await runLong('npm', ['install', '-g', '@anthropic-ai/claude-code'], inherit);
    return { ok: ok && claudeCheck().ok, detail: ok ? 'Claude CLI installed' : 'Could not install the Claude CLI (try: npm i -g @anthropic-ai/claude-code)' };
  },
  async chrome(inherit = false) {
    const manual = 'Install Google Chrome from google.com/chrome, then re-run the check.';
    const brew = MAC ? ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'].find((f) => existsSync(f)) : null;
    if (!WIN && !brew) return { ok: false, detail: manual };
    const ok = brew ? await runLong(brew, ['install', '--cask', 'google-chrome'], inherit)
      : await runLong('winget', ['install', '-e', '--id', 'Google.Chrome', '--accept-package-agreements', '--accept-source-agreements'], inherit);
    return { ok: ok && chromeCheck().ok, detail: ok ? 'Chrome installed' : 'Could not install Chrome (get it from google.com/chrome)' };
  },
  /** Opens a visible window for the user to sign in; resolves when it is closed. Passwords are never touched. */
  async geminiLogin(inherit = false, { chatgpt = false, replace = false } = {}) {
    if (!playwrightCheck().ok || !chromeCheck().ok) return { ok: false, detail: 'Gemini sign-in needs Chrome and playwright-core. Use Check setup in Options.' };
    if (geminiLoginWindow && geminiLoginWindow.chatgpt !== chatgpt) {
      return { ok: false, detail: 'Finish the sign-in already open in the bridge Chrome profile, then try again.' };
    }
    if (!geminiLoginWindow) {
      geminiLoginWindow = (async () => {
        const { withGeminiLogin } = await import('./geminiweb.mjs');
        if (replace && !chatgpt) {
          const { forgetGeminiHttpSession } = await import('./geminihttp.mjs');
          await forgetGeminiHttpSession();
        }
        const args = ['login.mjs', ...(chatgpt ? ['--chatgpt'] : []), ...(replace ? ['--replace'] : [])];
        const opened = await withGeminiLogin(() => runLong(process.execPath, args, inherit, { shell: false }));
        if (!opened) return { ok: false, detail: chatgpt
          ? 'ChatGPT device sign-in did not complete. Enable device code sign-in in ChatGPT settings or use Sign in to ChatGPT.'
          : 'Could not open the Gemini sign-in window. Close any existing bridge sign-in window and try again.' };
        return chatgpt ? codexLoginCheck() : geminiLoginCheck({ refresh: true });
      })().finally(() => { geminiLoginWindow = null; });
      geminiLoginWindow.chatgpt = chatgpt;
    }
    return geminiLoginWindow;
  },
  async codexLogin({ replace = false, profile = false } = {}) {
    const bin = findCodex();
    if (!bin) return { ok: false, detail: 'Install Codex CLI with npm install -g @openai/codex, then try again.' };
    if (profile && (!chromeCheck().ok || !playwrightCheck().ok)) {
      return { ok: false, detail: 'The bridge Chrome profile needs Chrome and playwright-core. Use Check setup in Options.' };
    }
    const checked = await codexLoginCheck(bin);
    if (checked.ok && !replace) return checked;
    if (replace && !(await codexAuthCommand(bin, 'logout', 15000)) && checked.ok) {
      return { ok: false, detail: 'Could not sign out of the previous Codex session. Try again.' };
    }
    if (profile) return fixes.geminiLogin(false, { chatgpt: true });
    const ok = await codexAuthCommand(bin, 'login');
    return ok ? codexLoginCheck(bin) : { ok: false, detail: 'The ChatGPT sign-in did not finish. Try opening it again from Options.' };
  },
  async claudeLogin(inherit = false, { replace = false } = {}) {
    const bin = findClaude();
    if (!bin) return { ok: false, detail: 'Install the Claude CLI first.' };
    if (inherit) { const ok = await runLong(WIN ? `"${bin}"` : bin, ['auth', 'login'], true); return { ok, detail: 'Claude sign-in finished' }; }
    const checked = claudeLoginCheck();
    if (checked.ok && !replace) return checked;
    if (replace && !(await hiddenClaudeAuth(bin, ['logout'], 15000)) && checked.ok) {
      return { ok: false, detail: 'Could not sign out of the previous Claude session. Try again.' };
    }
    const ok = await hiddenClaudeAuth(bin, ['login', '--claudeai'], 8 * 60000);
    return ok ? claudeLoginCheck() : { ok: false, detail: 'The Claude sign-in did not finish. Try opening it again from Options.' };
  }
};

/** Extension id of THIS unpacked extension, read from Chrome's own profile files (or given with --extension-id). */
export function findExtensionId(given) {
  if (given) return given;
  const norm = (p) => String(p).toLowerCase().replace(/[\\/]+/g, '/').replace(/\/+$/, '');
  const ext = norm(join(HERE, '..'));
  const base = WIN ? join(process.env.LOCALAPPDATA || '', 'Google/Chrome/User Data') : process.platform === 'darwin' ? join(process.env.HOME || '', 'Library/Application Support/Google/Chrome') : join(process.env.HOME || '', '.config/google-chrome');
  if (!existsSync(base)) return null;
  for (const dir of readdirSync(base)) {
    for (const f of ['Secure Preferences', 'Preferences']) {
      try {
        const settings = JSON.parse(readFileSync(join(base, dir, f), 'utf8')).extensions?.settings || {};
        for (const [id, v] of Object.entries(settings)) if (v.path && norm(v.path) === ext) return id;
      } catch { /* not a profile */ }
    }
  }
  return null;
}

/**
 * Windows and macOS: register the Native Messaging host so the extension's "Start bridge" button can launch the bridge.
 * Current user only (HKCU on Windows, ~/Library on macOS), no admin. Only the extension with this id may use the host.
 */
export function registerNative(extensionId) {
  if (!WIN && !MAC) return { ok: false, detail: 'Start-from-Options works on Windows and macOS only: run "node setup.mjs" from a terminal.' };
  const id = findExtensionId(extensionId);
  if (!id) return { ok: false, detail: 'Could not find the extension in Chrome. Load it unpacked first, or run: node setup.mjs --extension-id <id from chrome://extensions>' };
  if (MAC) {
    try { registerNativeMac(id, { here: HERE }); } catch (e) { return { ok: false, detail: `Could not register the Start button: ${e.message}` }; }
    return { ok: true, detail: `Options "Start bridge" button enabled for extension ${id}` };
  }
  const cmd = join(HERE, 'native-host.cmd');
  writeFileSync(cmd, ['@echo off', `"${process.execPath}" "${join(HERE, 'native-host.mjs')}"`, ''].join('\r\n'));
  const manifest = join(HERE, 'com.lecturehelper.bridge.json');
  writeFileSync(manifest, JSON.stringify({ name: 'com.lecturehelper.bridge', description: 'Starts the Vid2Study bridge', path: cmd, type: 'stdio', allowed_origins: [`chrome-extension://${id}/`] }, null, 2));
  const ok = spawnSync('reg', ['add', 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.lecturehelper.bridge', '/ve', '/d', manifest, '/f'], { windowsHide: true }).status === 0;
  return { ok, detail: ok ? `Options "Start bridge" button enabled for extension ${id}` : 'Could not write the registry entry' };
}

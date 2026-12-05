/** One-time sign-in: opens a VISIBLE Chrome with the bridge profile. Sign in to Google, then close the window. */
import { chromium } from 'playwright-core';
import { createInterface } from 'node:readline';
import { PROFILE, LAUNCH } from './geminiweb.mjs';
import { findCodex, spawnCodexDeviceLogin } from './codex.mjs';

const chatgpt = process.argv.includes('--chatgpt');
const replace = process.argv.includes('--replace');
const bin = chatgpt ? findCodex() : null;
if (chatgpt && !bin) throw new Error('Install Codex CLI with npm install -g @openai/codex first.');
const ctx = await chromium.launchPersistentContext(PROFILE, { ...LAUNCH, headless: false, viewport: null });
const page = ctx.pages()[0] || (await ctx.newPage());
const closed = new Promise(resolve => ctx.once('close', resolve));
const timer = setTimeout(() => { process.exitCode = 1; void ctx.close().catch(() => {}); }, (chatgpt ? 15.5 : 8) * 60000);
try {
  if (!chatgpt) {
    if (replace) await ctx.clearCookies({ domain: /(^|\.)google\.com$/i });
    const app = 'https://gemini.google.com/app';
    await page.goto(replace ? 'https://accounts.google.com/ServiceLogin?continue=' + encodeURIComponent(app) : app);
    console.log('Sign in to Google in the window, then close it.');
    await closed;
  } else {
    const cli = spawnCodexDeviceLogin(bin);
    const exit = new Promise(resolve => {
      cli.once('close', resolve);
      cli.once('error', () => resolve(1));
    });
    const streams = [cli.stdout, cli.stderr].map(input => createInterface({ input }));
    let shown = false;
    const show = async code => {
      await page.goto('about:blank');
      await page.setContent('<title>Vid2Study · ChatGPT sign-in</title><h1>ChatGPT sign-in code</h1>' +
        '<p>Enter this one-time code in the OpenAI sign-in tab.</p><pre style="font-size:2rem"></pre>' +
        '<a href="https://auth.openai.com/codex/device" target="_blank" rel="noopener">Open ChatGPT sign-in</a>');
      await page.locator('pre').evaluate((node, value) => { node.textContent = value; }, code);
      const auth = await ctx.newPage();
      await auth.goto('https://auth.openai.com/codex/device');
      await auth.bringToFront();
    };
    for (const stream of streams) {
      let following = false;
      stream.on('line', line => {
        const clean = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
        const code = following && /^[A-Z0-9]+(?:-[A-Z0-9]+)+$/i.test(clean) ? clean : '';
        if (clean) following = /enter this one-time code/i.test(clean);
        if (code && !shown) {
          shown = true;
          void show(code).catch(() => { if (cli.exitCode == null) cli.kill(); });
        }
      });
    }
    try {
      process.exitCode = (await Promise.race([exit, closed.then(() => 1)])) ?? 1;
    } finally {
      for (const stream of streams) stream.close();
      if (cli.exitCode == null) cli.kill();
    }
  }
} finally {
  clearTimeout(timer);
  await ctx.close().catch(() => {});
}
console.log('Done. Start the bridge with: npm start');

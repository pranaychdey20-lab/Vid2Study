/**
 * Local bridge for the Vid2Study extension (a Chrome extension cannot start Playwright or local CLIs).
 *   GET  /health            -> { ok, backends }
 *   GET  /stt/engines       -> { engines: [...] } the optional local transcribers (localstt.mjs), installed or not, with install sizes
 *   POST /stt/transcribe?engine=rishi&language=en (body: 16 kHz WAV) -> { segments }
 *   POST /setup/pick-folder -> { dir } (the system's folder dialog) ; POST /setup/stt { engine, dir } -> start an install there ;
 *        POST /setup/stt { engine, remove: true } -> delete that install (only its own files)
 *   POST /generate          -> { backend, model, prompt, system?, images?:[{mime,b64}], json?, effort? }
 *                              reply { text, usage:{in,out}, truncated }
 *   POST /youtube/subs      -> { id } -> { text, lang }  captions through yt-dlp (youtube.mjs)
 *   POST /youtube/media     -> { id, kind:'audio'|'video', maxHeight? } -> the file itself (audio/mp4, video/mp4)
 *   GET  /youtube/status, POST /youtube/update -> yt-dlp version / force the weekly self-update now
 * Security: listens on 127.0.0.1 only, needs the secret in bridge/token.txt (header x-bridge-token; paste it as the
 * "API key" of the provider in the extension Options), and only answers requests from chrome-extension:// origins,
 * so a web page cannot use your Claude / Google sessions.
 */
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runClaude, findClaude } from './claude.mjs';
import { runCodex, findCodex } from './codex.mjs';
import { geminiLoginCheck, status, fixes } from './checks.mjs';
import { askGeminiHttp } from './geminihttp.mjs';
import { geminiBrowserSession, needsGeminiBrowser, parseModel } from './gemini-selection.mjs';
import { statSync, createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import * as yt from './youtube.mjs';
import * as localStt from './localstt.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.BRIDGE_PORT || 8787);
const TOKEN_FILE = join(HERE, 'token.txt');
if (!existsSync(TOKEN_FILE)) writeFileSync(TOKEN_FILE, randomBytes(24).toString('hex'));
const TOKEN = readFileSync(TOKEN_FILE, 'utf8').trim();
const MAX_BODY = 300 * 1024 * 1024;

let gemini = null; // loaded on first use, so the Claude CLI backend works without playwright-core installed
async function geminiBackend() {
  if (gemini) return gemini;
  try { gemini = await import('./geminiweb.mjs'); } catch (e) {
    throw Object.assign(new Error(`Gemini web needs playwright-core: run "npm install" in the bridge folder (${e.message.split('\n')[0]}).`), { status: 503 });
  }
  return gemini;
}

// Cap parallel Claude CLI runs (each is a process); Gemini web has its own one-at-a-time queue.
let claudeActive = 0;
const claudeWaiters = [];
async function claudeSlot() {
  if (claudeActive >= 3) await new Promise((r) => claudeWaiters.push(r));
  claudeActive++;
  return () => { claudeActive--; claudeWaiters.shift()?.(); };
}

/** "sonnet:high" -> { model: 'sonnet', effort: 'high' }; a name without a known effort suffix is returned as it is. */
function splitEffort(name) {
  const m = /^(.*):(none|minimal|low|medium|high|xhigh|max)$/i.exec(String(name || ''));
  return m ? { model: m[1], effort: m[2].toLowerCase() } : { model: name, effort: undefined };
}

/** Ask for JSON only when the extension wants JSON (the CLI and the web app have no JSON mode). */
const withJson = (prompt, json) => (json ? `${prompt}\n\nReply with a single valid JSON value only: no code fence, no commentary.` : prompt);

function send(res, status, body, origin) {
  const h = { 'Content-Type': 'application/json' };
  if (origin) { h['Access-Control-Allow-Origin'] = origin; h.Vary = 'Origin'; }
  res.writeHead(status, h);
  res.end(JSON.stringify(body));
}

const geminiProgress = new Map();
const stopBackends = () => Promise.allSettled([localStt.stop(), gemini?.closeGemini?.()]);
const activeBackends = new Map();
const signingIn = new Set();
const loginBackends = {
  gemini: ['gemini-web'], claude: ['claude-cli'], codex: ['codex-cli'], 'codex-profile': ['codex-cli', 'gemini-web']
};
const server = createServer(async (req, res) => {
  const origin = req.headers.origin || '';
  const okOrigin = origin.startsWith('chrome-extension://') ? origin : '';
  if (origin && !okOrigin) return send(res, 403, { error: { message: 'Origin not allowed.' } });
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': okOrigin, 'Access-Control-Allow-Headers': 'content-type, x-bridge-token', 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Max-Age': '600', Vary: 'Origin' });
    return res.end();
  }
  if (req.method === 'GET' && req.url === '/ping') return send(res, 200, { ok: true }, okOrigin); // lets Options tell "not running" from "wrong token"
  if (req.headers['x-bridge-token'] !== TOKEN) return send(res, 401, { error: { message: 'Wrong or missing bridge token. Paste the contents of bridge/token.txt as the API key.' } }, okOrigin);
  try {
    if (req.method === 'GET' && req.url?.startsWith('/progress/')) {
      return send(res, 200, geminiProgress.get(req.url.slice('/progress/'.length)) || {}, okOrigin);
    }
    if (req.method === 'GET' && req.url === '/health') {
      return send(res, 200, { ok: true, backends: { 'claude-cli': !!findClaude(), 'codex-cli': !!findCodex(), 'gemini-web': true } }, okOrigin);
    }
    if (req.method === 'POST' && req.url === '/shutdown') {
      send(res, 200, { ok: true }, okOrigin);
      setTimeout(async () => { await stopBackends(); process.exit(0); }, 200);
      return;
    }
    if (req.method === 'GET' && req.url === '/status/gemini') {
      const result = signingIn.has('gemini-web') ? { ok: null, detail: 'Sign-in in progress' } : await geminiLoginCheck();
      return send(res, 200, result, okOrigin);
    }
    if (req.method === 'GET' && req.url.startsWith('/status')) {
      return send(res, 200, await status({ deep: req.url.includes('deep=1') && !signingIn.has('gemini-web') }), okOrigin);
    }
    if (req.method === 'POST' && req.url.startsWith('/setup/')) {
      const what = req.url.slice(7); // fix: playwright | claude | chrome ; login: gemini | claude
      const login = /^(login|reauth)-(gemini|claude|codex|codex-profile|codex-isolated|codex-profile-isolated)$/.exec(what);
      if (login) {
        const [, action, target] = login;
        const provider = target.replace(/-isolated$/, '');
        const backends = loginBackends[provider];
        if (backends.some(backend => signingIn.has(backend) || activeBackends.get(backend))) {
          return send(res, 409, { ok: false, detail: 'Wait for the provider’s current request or sign-in to finish, then try again.' }, okOrigin);
        }
        backends.forEach(backend => signingIn.add(backend));
        try {
          const replace = action === 'reauth';
          const result = await (provider === 'gemini' ? fixes.geminiLogin(false, { replace })
            : provider === 'claude' ? fixes.claudeLogin(false, { replace })
              : fixes.codexLogin({ replace, profile: provider === 'codex-profile' }));
          return send(res, 200, result, okOrigin);
        } finally {
          backends.forEach(backend => signingIn.delete(backend));
        }
      }
      if (what === 'pick-folder') return send(res, 200, { dir: localStt.pickFolder() }, okOrigin);
      if (what === 'stt') { // install a local transcriber into the folder the student chose
        let body = '';
        for await (const c of req) { body += c; if (body.length > 10000) return send(res, 413, { error: { message: 'Request too large.' } }, okOrigin); }
        const j = JSON.parse(body || '{}');
        return send(res, 200, j.remove === true ? localStt.remove(String(j.engine || '')) : localStt.install(String(j.engine || ''), typeof j.dir === 'string' ? j.dir : ''), okOrigin);
      }
      const table = { ytdlp: fixes.ytdlp, playwright: fixes.playwright, claude: fixes.claude, chrome: fixes.chrome };
      if (!table[what]) return send(res, 404, { error: { message: 'Unknown setup step.' } }, okOrigin);
      return send(res, 200, await table[what](), okOrigin);
    }
    // ---- free local speech-to-text (localstt.mjs) ----
    if (req.method === 'GET' && req.url === '/stt/engines') return send(res, 200, { engines: localStt.engines() }, okOrigin);
    if (req.method === 'POST' && req.url.startsWith('/stt/release?')) {
      const session = new URL(req.url, 'http://localhost').searchParams.get('session');
      if (!/^[a-f0-9-]{36}$/i.test(session || '')) return send(res, 400, { error: { message: 'Invalid transcription session.' } }, okOrigin);
      await localStt.release(session);
      return send(res, 200, { ok: true }, okOrigin);
    }
    if (req.method === 'POST' && req.url.startsWith('/stt/transcribe')) {
      let size = 0; const chunks = [];
      for await (const c of req) { size += c.length; if (size > 40 * 1048576) return send(res, 413, { error: { message: 'Audio piece too large.' } }, okOrigin); chunks.push(c); }
      const ac = new AbortController();
      res.on('close', () => { if (!res.writableEnded) ac.abort(); });
      const q = new URL(req.url, 'http://x').searchParams;
      if (res.destroyed) ac.abort();
      const session = q.get('session');
      return send(res, 200, await localStt.transcribe(q.get('engine') || '', Buffer.concat(chunks),
        { language: q.get('language') || 'en', signal: ac.signal, session: /^[a-f0-9-]{36}$/i.test(session || '') ? session : undefined }), okOrigin);
    }
    // ---- YouTube via yt-dlp (captions / audio / video without playing the video) ----
    if (req.method === 'GET' && req.url === '/youtube/status') return send(res, 200, yt.ytdlpStatus(), okOrigin);
    if (req.method === 'POST' && req.url === '/youtube/update') return send(res, 200, await yt.updateYtDlp(true), okOrigin);
    if (req.method === 'POST' && (req.url === '/youtube/subs' || req.url === '/youtube/media')) {
      let body = '';
      for await (const c of req) { body += c; if (body.length > 10000) return send(res, 413, { error: { message: 'Request too large.' } }, okOrigin); }
      const j = JSON.parse(body || '{}');
      const ac = new AbortController();
      res.on('close', () => { if (!res.writableEnded) ac.abort(); });
      if (req.url === '/youtube/subs') return send(res, 200, await yt.subs(j.id, { signal: ac.signal }), okOrigin);
      const m = await yt.media(j.id, j.kind === 'video' ? 'video' : 'audio', { maxHeight: j.maxHeight, signal: ac.signal });
      try {
        const size = statSync(m.file).size;
        res.writeHead(200, { 'Content-Type': m.mime, 'Content-Length': size, ...(okOrigin ? { 'Access-Control-Allow-Origin': okOrigin, Vary: 'Origin' } : {}) });
        await pipeline(createReadStream(m.file), res);
      } finally { m.cleanup(); }
      return;
    }
    if (req.method === 'POST' && (req.url === '/generate' || req.url === '/pdf')) {
      let size = 0; const chunks = [];
      for await (const c of req) { size += c.length; if (size > MAX_BODY) return send(res, 413, { error: { message: 'Request too large.' } }, okOrigin); chunks.push(c); }
      const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const ac = new AbortController();
      res.on('close', () => { if (!res.writableEnded) ac.abort(); }); // the extension gave up: stop the work
      if (req.url === '/pdf') {
        if (typeof j.html !== 'string' || !j.html.trim()) return send(res, 400, { error: { message: 'Printable notes are required.' } }, okOrigin);
        const { buffer } = await (await geminiBackend()).renderNotesPdf(j.html, AbortSignal.any([ac.signal, AbortSignal.timeout(120000)]));
        res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': buffer.length,
          ...(okOrigin ? { 'Access-Control-Allow-Origin': okOrigin, Vary: 'Origin' } : {}) });
        res.end(buffer);
        return;
      }
      const o = { prompt: withJson(String(j.prompt || ''), j.json), system: j.system, images: Array.isArray(j.images) ? j.images : [], attachments: Array.isArray(j.attachments) ? j.attachments.filter(a => a && typeof a.text === 'string' && typeof a.name === 'string') : [], history: Array.isArray(j.history) ? j.history : [], model: j.model, session: j.session, signal: ac.signal, search: j.search === true && !j.json };
      if (signingIn.has(j.backend)) {
        return send(res, 409, { error: { message: 'Finish signing in to this provider before starting a request.' } }, okOrigin);
      }
      activeBackends.set(j.backend, (activeBackends.get(j.backend) || 0) + 1);
      try {
        let out;
        if (j.backend === 'claude-cli') {
          const done = await claudeSlot();
          const m = splitEffort(j.model);
          try { out = await runClaude({ ...o, bundle: j.bundle === true, model: m.model, effort: m.effort || j.effort }); } finally { done(); }
        } else if (j.backend === 'codex-cli') {
          out = await runCodex({ ...o, effort: j.effort });
        } else if (j.backend === 'gemini-web') {
          const id = /^[a-f0-9-]{36}$/i.test(j.progressId || '') && !geminiProgress.has(j.progressId) ? j.progressId : null;
          const onProgress = message => { if (id) geminiProgress.set(id, { message }); };
          const deadline = setTimeout(() => ac.abort(), 30 * 60000);
          o.onProgress = onProgress;
          // Gemini web takes files, not message parts: a text attachment is uploaded like a picture (it counts toward the 10-file limit)
          o.images = [...o.images, ...o.attachments.map(a => ({ b64: Buffer.from(a.text, 'utf8').toString('base64'), mime: 'text/plain', name: a.name.replace(/[^\w. -]/g, '').slice(0, 60) || 'notes.txt' }))];
          try {
            if (!parseModel(o.model)) throw Object.assign(new Error('Unknown Gemini web model.'), { status: 400 });
            const notesHtml = typeof j.notesHtml === 'string' && j.notesHtml;
            if (notesHtml) {
              onProgress('Making a PDF of the combined notes locally');
              o.notesPdf = await (await geminiBackend()).renderNotesPdf(notesHtml, ac.signal);
            }
            const browserOnly = notesHtml || process.env.GEMINI_BROWSER_ONLY || needsGeminiBrowser(o.model, o.session);
            if (!browserOnly) {
              try { out = await askGeminiHttp(o); } catch (e) {
                if (e.status === 401 || o.signal.aborted || o.session) throw e;
                console.log(`Gemini HTTP failed (${e.message}); using the browser.`);
              }
            }
            if (!out && o.session && !geminiBrowserSession(o.session)) throw Object.assign(new Error('The previous Gemini conversation cannot be resumed through this route.'), { status: 409 });
            if (!out) {
              onProgress('Waiting for the Gemini browser to become available');
              out = await (await geminiBackend()).askGemini(o);
            }
            console.log(`Gemini ${String(j.model || 'auto').replace(/[^\w:-]/g, '')}: returned ${out.text.length} answer characters (${o.images.length} images sent to bridge).`);
          } catch (error) {
            if (ac.signal.aborted && !res.destroyed) throw Object.assign(new Error('Gemini did not finish within 30 minutes.'), { status: 504 });
            throw error;
          } finally {
            clearTimeout(deadline);
            if (id) geminiProgress.delete(id);
          }
        } else return send(res, 400, { error: { message: `Unknown backend "${j.backend}".` } }, okOrigin);
        return send(res, 200, out, okOrigin);
      } finally {
        const remaining = activeBackends.get(j.backend) - 1;
        if (remaining) activeBackends.set(j.backend, remaining);
        else activeBackends.delete(j.backend);
      }
    }
    return send(res, 404, { error: { message: 'Not found.' } }, okOrigin);
  } catch (e) {
    const code = e.code === 'GEMINI_LOGIN_REQUIRED' ? e.code : undefined;
    return send(res, e.status || 500, { error: { message: e.message, code } }, okOrigin);
  }
});

// a Gemini web answer can take up to 10 min and a yt-dlp download longer: never cut a request off on time
// the bridge must survive a stray error in one request (a crash would cut every call running at that moment: the extension
// sees "Failed to fetch"); log it and keep serving
process.on('uncaughtException', (e) => console.log(`Bridge error (still running): ${e?.stack || e}`));
process.on('unhandledRejection', (e) => console.log(`Bridge error (still running): ${e?.stack || e}`));
server.requestTimeout = 0;
server.timeout = 0;
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') { console.log(`The bridge is already running on port ${PORT}. Nothing to do.`); process.exit(0); }
  throw e;
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Vid2Study bridge on http://127.0.0.1:${PORT}`);
  console.log(`Token (paste as the API key in Options): ${TOKEN}`);
  console.log(`Claude CLI: ${findClaude() || 'NOT FOUND'}`);
  const y = yt.ytdlpStatus();
  console.log(`yt-dlp: ${y.path ? `${y.version || 'installed'} (refreshes itself weekly)` : 'downloaded on first YouTube use'}`);
  yt.startWeeklyUpdates();
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => { await stopBackends(); process.exit(0); });
}

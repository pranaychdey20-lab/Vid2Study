/**
 * LLM client (ES module) for the three provider types: Gemini, OpenAI-compatible, Anthropic.
 * Text calls only here (the video upload/summary calls live in pipeline.js and reuse `gfetch`).
 * Every call returns token usage so the extension can show what a lecture cost.
 */
import { MODELS } from './common.js';
import { KNOWN_SERVICES, BRIDGE_MODELS, isBridge } from './settings.js';
import { log } from './log.js';

export const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
  });

const trim = (u) => String(u || '').replace(/\/+$/, '');

/** Auth headers for a provider. The key is only ever sent in a header, never logged. */
let bridgeToken = ''; // fetched from the native host; wins over a stale saved one

/** Ask the native-messaging host (bridge/native-host.mjs) to start the bridge or hand over its token. */
export async function nativeBridge(cmd) {
  try { const r = await chrome.runtime.sendNativeMessage('com.lecturehelper.bridge', { cmd }); if (r?.token) bridgeToken = r.token; return r || { ok: false }; } catch (e) { return { ok: false, error: e.message }; }
}

export function authHeaders(p) {
  if (isBridge(p)) return { 'x-bridge-token': bridgeToken || p.apiKey || '' };
  if (p.type === 'gemini') return { 'x-goog-api-key': p.apiKey };
  if (p.type === 'anthropic') {
    return { 'x-api-key': p.apiKey, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' };
  }
  return p.apiKey ? { Authorization: `Bearer ${p.apiKey}` } : {};
}

/** Turn a failed response into a short, friendly Error. */
export async function apiError(res, p) {
  let msg = '', code;
  try {
    const j = await res.json();
    msg = j?.error?.message || j?.message || (typeof j?.error === 'string' ? j.error : '');
    code = j?.error?.code;
  } catch { /* not JSON */ }
  const who = p?.name || 'The AI service';
  const retryAfter = res.headers.get('retry-after');
  const err = (text) => Object.assign(new Error(text), { status: res.status, apiMessage: msg, code });
  if (code === 'GEMINI_LOGIN_REQUIRED' && msg) return err(msg);
  switch (res.status) {
    case 400: return err(`${who} rejected the request (400): ${msg || 'bad request'}. Check the model name in Options.`);
    case 401:
    case 403: return err(`${who} refused access (${res.status}): ${msg || 'invalid API key or missing permission'}.`);
    case 404: return err(`Not found (404): ${msg || 'check the model name or URL in Options'}.`);
    case 413: return err(`The request is too large for ${who} (413).`);
    case 429: return err(`Rate limited by ${who}${retryAfter ? `, retry in ${retryAfter}s` : ''}. ${msg} Try again later.`);
    default: return err(`${who} error ${res.status}: ${msg || res.statusText}`);
  }
}

/**
 * fetch() with provider auth, retries (429/5xx/network) and friendly errors.
 * With `keep400`, a 400 response is returned so the caller can adapt its parameters.
 * @returns {Promise<Response>}
 */
const LONG_WAIT_S = 90; // a rate limit asking for longer than this is reported instead of waited out
export async function gfetch(url, opts, p, signal, onWait, { keep400 = false, retries = 3, retry429 = true } = {}) {
  const model = modelOf(opts, url);
  const who = `${p.name || 'the AI service'}${model ? ` (model ${model})` : ''}`;
  let healed = false; // bridge: start it / refresh its token once, automatically
  if (isBridge(p) && !bridgeToken && !p.apiKey) healed = (await nativeBridge('start')).ok;
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, { ...opts, signal, headers: { ...(opts.headers || {}), ...authHeaders(p) } });
    } catch (e) {
      if (signal?.aborted) throw e;
      if (isBridge(p) && !healed) { healed = true; if ((await nativeBridge('start')).ok) { attempt--; continue; } } // bridge was not running
      if (attempt < retries) {
        log.alert('llm', `Network error talking to ${who}; retry ${attempt + 1}/${retries}`, { error: e.message });
        await sleep(2 ** attempt * 1500, signal);
        continue;
      }
      const hint = isBridge(p) ? ' Is the bridge running? Start it with "npm start" in the extension\'s bridge folder.' : '';
      const err = Object.assign(new Error(`Network error talking to ${p.name || 'the AI service'}: ${e.message}.${hint}`), { status: 0 });
      log.error('llm', `${who} unreachable after ${attempt + 1} attempt(s): ${e.message}`);
      throw err;
    }
    if (res.ok || (keep400 && res.status === 400)) return res;
    const authError = res.status === 401 && isBridge(p) ? await apiError(res, p) : null;
    if (authError && authError.code !== 'GEMINI_LOGIN_REQUIRED' && !healed) {
      healed = true;
      if ((await nativeBridge('token')).ok) { attempt--; continue; }
    }
    if ((res.status === 429 || res.status >= 500) && attempt < retries && !(isBridge(p) && res.status === 504)) {
      const ra = Number(res.headers.get('retry-after'));
      if (res.status === 429 && (!retry429 || ra > LONG_WAIT_S)) { // minutes of silent waiting helps nobody: say so now, so the job can pause or switch model
        const detail = (await apiError(res, p)).message;
        const until = new Date(Date.now() + ra * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const err = Object.assign(new Error(`Rate limit reached: ${p.name || 'the AI service'}${ra > 0 ? ` asks to wait ${Math.ceil(ra / 60)} min (until about ${until})` : ''}. ${detail}`), { status: 429, retryAfter: ra });
        log.error('llm', `${who}: ${err.message}`);
        throw err;
      }
      const wait = ra > 0 ? ra * 1000 : 2 ** attempt * 3000;
      const why = res.status === 429 ? 'rate limit reached' : `server error ${res.status}`;
      log.alert('llm', `${who}: ${why}; waiting ${Math.round(wait / 1000)} s, retry ${attempt + 1}/${retries}`, { status: res.status, retry_after_s: ra || undefined });
      onWait?.(res.status === 429 ? `Rate limited, retrying in ${Math.round(wait / 1000)}s...` : `AI error ${res.status}, retrying...`);
      await sleep(wait, signal);
      continue;
    }
    const err = authError || await apiError(res, p);
    log.error('llm', `${who} failed after ${attempt + 1} attempt(s), status ${res.status}: ${err.message}`);
    throw err;
  }
}

/** Let the user sign into the bridge's own Chrome profile and verify that the session works. */
export async function signInGemini(p, { replace = false } = {}) {
  const action = replace ? 'reauth-gemini' : 'login-gemini';
  const res = await gfetch(`${trim(p.baseUrl)}/setup/${action}`, { method: 'POST' },
    p, AbortSignal.timeout(600000), null, { retries: 0 });
  const result = await res.json();
  if (!result.ok) throw new Error(result.detail || 'Gemini sign-in could not be verified.');
  return result.detail;
}

/** The model name for a request (from the JSON body, or the Gemini URL), for log lines only. */
function modelOf(opts, url) {
  try {
    if (typeof opts?.body === 'string') { const m = JSON.parse(opts.body).model; if (m) return m; }
    return decodeURIComponent((/models\/([^:/?]+)/.exec(String(url)) || [])[1] || '') || null;
  } catch { return null; }
}

/**
 * Fetch the model list for a provider (used right after the key/URL are pasted).
 * @returns {Promise<string[]>} model ids, sorted
 */
export async function listModels(p, signal) {
  const base = trim(p.baseUrl);
  if (isBridge(p)) { // proves the bridge is up and the token is right; the model names are fixed
    const health = await gfetch(`${base}/health`, { method: 'GET' }, p, signal, null, { retries: 0 });
    if (p.type === 'codexcli' && !(await health.json()).backends?.['codex-cli']) {
      throw new Error('Codex CLI is unavailable. Restart the bridge and use Check setup in Options.');
    }
    return [...BRIDGE_MODELS[p.type]];
  }
  let url;
  if (p.type === 'gemini') url = `${base}/v1beta/models?pageSize=200`;
  else if (p.type === 'anthropic') url = `${base}/v1/models?limit=100`;
  else url = `${base}/models`;
  const res = await gfetch(url, { method: 'GET' }, p, signal, null, { retries: 0 });
  const data = await res.json();
  let ids;
  if (p.type === 'gemini') {
    ids = (data.models || [])
      .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => String(m.name).replace(/^models\//, ''));
  } else {
    // Drop models that cannot chat (speech, embeddings, moderation, retired ones).
    ids = (data.data || data.models || [])
      .filter((m) => m.active !== false)
      .map((m) => m.id || m.name)
      .filter((id) => id && !/whisper|tts|speech|embed|guard|moderation|dall-e|rerank|playai|transcribe/i.test(id));
  }
  return [...new Set(ids)].sort();
}

/** Gemini thinking config for a model id. Text stages ask for the least thinking (saves tokens). */
export function thinkingFor(modelId, level, { minimal = false } = {}) {
  // Gemini 2.5 can switch thinking off (Flash) or down to its floor (Pro): the cheapest option for text stages.
  if (minimal && /^gemini-2\.5/.test(modelId)) return { thinkingBudget: /pro/.test(modelId) ? 128 : 0 };
  const known = MODELS.find((m) => m.id === modelId);
  let lv = level;
  if (minimal) lv = known ? (known.levels.includes('minimal') ? 'minimal' : 'low') : 'low';
  else if (!lv || (known && !known.levels.includes(lv))) lv = known?.level || 'medium';
  if (/^gemini-2\.5/.test(modelId)) {
    const budget = { minimal: 0, low: 1024, medium: 8192, high: 24576 }[lv] ?? 8192;
    return { thinkingBudget: /pro/.test(modelId) ? Math.max(budget, 128) : budget };
  }
  if (/^gemini-[3-9]/.test(modelId)) return { thinkingLevel: lv };
  return undefined;
}

/** Pull the first JSON value out of a model reply (handles code fences and chatter). */
export function parseJsonLoose(text) {
  let t = String(text || '').trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  if (fence) t = fence[1].trim();
  try { return JSON.parse(t); } catch { /* look for the outermost braces */ }
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
  throw new Error('The AI did not return valid JSON.');
}

/**
 * One text-in, text-out call on any provider.
 * @param {object} p provider  @param {string} model
 * @param {{prompt:string, system?:string, json?:object|boolean, maxTokens?:number, temperature?:number,
 *          level?:string, signal?:AbortSignal, onWait?:Function}} o
 *   `json`: pass a Gemini response schema (or true) to ask for JSON output.
 * @returns {Promise<{text:string, usage:{in:number,out:number}}>}
 */
export async function generate(p, model, { prompt, system, json, maxTokens = 2048, temperature = 0.4, level, signal, onWait, images = [], thinking: wantThinking = false, retries = 3, search = false, session, notesHtml, singleRequest = false, attachments = [], history = [], bundle = false }) {
  const opts = { prompt, system, json, maxTokens, temperature, level, signal, onWait, images, thinking: wantThinking, retries, session, notesHtml, singleRequest, attachments, history, bundle };
  if (singleRequest) return generateOnce(p, model, { ...opts, retries: 0, search: search && !json && !!searchTool(p, model) });
  if (search && !json && searchTool(p, model)) {
    // Web search lets the writer check facts and add context. Not every model accepts it: retry plainly.
    try { return await generateOnce(p, model, { ...opts, search: true }); } catch (e) {
      if (e?.name === 'AbortError' || signal?.aborted) throw e;
      console.warn('[Vid2Study] web search not accepted, retrying without:', e?.message);
    }
  }
  const r = await generateOnce(p, model, opts);
  if (r.truncated) log.alert('llm', `${model} stopped at its output limit (${opts.maxTokens} tokens); the reply is cut short`, { provider: p.name });
  return r;
}

/**
 * How this provider + model searches the web, or null. Gemini: Google Search grounding; Anthropic: the
 * server-side web_search tool; OpenRouter: its "web" plugin; Groq compound models search by themselves.
 */
export function searchTool(p, model) {
  const m = String(model || '').toLowerCase();
  if (p.type === 'codexcli' || p.type === 'claudecli') return 'bridge';
  if (isBridge(p)) return null; // web interfaces manage their own search capability
  if (p.type === 'gemini') return /gemini-(1\.5|[2-9])/.test(m) && !/image|tts|embedding/.test(m) ? 'gemini' : null;
  if (p.type === 'anthropic') return 'anthropic';
  if (/openrouter\.ai/.test(p.baseUrl || '')) return 'openrouter';
  return null;
}

/** The assistant's search adapters include APIs with separate search endpoints. */
export function webSourceTool(p, model) {
  let host = '';
  try { host = new URL(p.baseUrl).hostname; } catch { /* Bridge and provider type still apply. */ }
  if (p.type === 'openai') {
    if (host === 'api.openai.com') return /-search(?:-|$)/i.test(model) ? 'openai-search' : 'openai-responses';
    if (host === 'api.x.ai') return 'xai-responses';
    if (host === 'api.mistral.ai') return 'mistral';
    if (host === 'api.perplexity.ai' && /^sonar(?:-|$)/i.test(model)) return 'sonar';
  }
  return searchTool(p, model);
}

export async function findWebSources(p, model, { prompt, signal, onWait, images = false }) {
  const tool = webSourceTool(p, model);
  const tools = [{ type: 'web_search' }];
  const base = trim(p.baseUrl);
  const send = async (endpoint, body) => (await gfetch(base + endpoint, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, p, signal, onWait, { retries: 0 })).json();

  if (tool === 'openai-search') {
    const data = await send('/chat/completions', { model, web_search_options: {}, messages: [{ role: 'user', content: prompt }] });
    const message = data.choices?.[0]?.message;
    return { text: message?.content || '', sources: (message?.annotations || []).map(a => a.url_citation || a) };
  }
  if (tool === 'openai-responses' || tool === 'xai-responses') {
    const body = { model, input: prompt, tools, store: false, max_output_tokens: 4000 };
    if (tool === 'openai-responses') body.include = ['web_search_call.action.sources'];
    else if (images) tools[0].enable_image_search = true;
    const data = await send('/responses', body);
    const output = data.output || [];
    const parts = output.filter(item => item.type === 'message').flatMap(item => item.content || []);
    const sources = [...parts.flatMap(part => part.annotations || []), ...output.flatMap(item => item.action?.sources || [])];
    return { text: parts.map(part => part.text || '').join(''), sources };
  }
  if (tool === 'mistral') {
    const data = await send('/conversations', { model, inputs: prompt, tools, store: false });
    const parts = (data.outputs || []).filter(item => item.type === 'message.output').flatMap(item => item.content || []);
    return {
      text: parts.map(part => typeof part === 'string' ? part : part.text || '').join(''),
      sources: parts.filter(part => part?.type === 'tool_reference' || part?.type === 'reference')
    };
  }
  if (tool === 'sonar') {
    const data = await send('/chat/completions', { model, messages: [{ role: 'user', content: prompt }] });
    return { text: data.choices?.[0]?.message?.content || '', sources: data.search_results || [] };
  }
  if (!tool) return { text: '', sources: [] };
  // generate() disables tools in JSON mode. The image prompt requests JSON and the caller parses it.
  return generate(p, model, { prompt, search: true, singleRequest: true, maxTokens: 2000, temperature: 0.2, signal, onWait });
}
export const findPictureSources = (p, model, options) => findWebSources(p, model, { ...options, images: true });

/**
 * Text files that travel WITH a request but not inside its prompt: the transcript and the slide evidence are data, the
 * prompt holds only the instructions. `{ name, text }`. Where a provider has no file part (OpenAI-compatible chat servers),
 * the same file goes in as one clearly delimited block ahead of the prompt, which also keeps the prefix cache-friendly.
 */
export const attachmentBlock = (a) => `<attachment name="${String(a.name).replace(/[^\w. -]/g, '')}">\n${a.text}\n</attachment>`;
export const withAttachments = (prompt, attachments = []) => attachments.length ? `${attachments.map(attachmentBlock).join('\n\n')}\n\n${prompt}` : prompt;
const b64Text = (text) => { const bytes = new TextEncoder().encode(text); let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); };

/** One user turn in each provider's own shape. `inline` = no file parts (retry path, or a server without them). */
const geminiTurn = (t, inline) => ({ role: 'user', parts: [
  ...(t.attachments || []).flatMap((a) => inline ? [] : [{ text: `Attached file ${a.name}:` }, { inline_data: { mime_type: 'text/plain', data: b64Text(a.text) } }]),
  ...(t.images || []).flatMap((im) => [...(im.label ? [{ text: im.label }] : []), { inline_data: { mime_type: im.mime || 'image/png', data: im.b64 } }]),
  { text: inline ? withAttachments(t.prompt, t.attachments) : t.prompt }] });
const anthropicTurn = (t, inline, cache) => {
  const files = inline ? [] : (t.attachments || []).map((a, i, all) => ({ type: 'document', title: a.name, source: { type: 'text', media_type: 'text/plain', data: a.text }, ...(cache && i === all.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}) }));
  const pics = (t.images || []).flatMap((im) => [...(im.label ? [{ type: 'text', text: im.label }] : []), { type: 'image', source: { type: 'base64', media_type: im.mime || 'image/png', data: im.b64 } }]);
  const body = inline ? withAttachments(t.prompt, t.attachments) : t.prompt;
  return { role: 'user', content: files.length || pics.length ? [...files, ...pics, { type: 'text', text: body }] : body };
};
const openaiTurn = (t) => {
  const body = withAttachments(t.prompt, t.attachments);
  return { role: 'user', content: (t.images || []).length ? [...t.images.flatMap((im) => [...(im.label ? [{ type: 'text', text: im.label }] : []), { type: 'image_url', image_url: { url: `data:${im.mime || 'image/png'};base64,${im.b64}` } }]), { type: 'text', text: body }] : body };
};
/** The earlier turns of a conversation, then the new one. `history` items: { role:'user', prompt, images?, attachments? } or { role:'assistant', text }. */
const conversation = (history, current, user, assistant) => [...history.map((h) => h.role === 'assistant' ? assistant(h.text) : user(h)), user(current)];

async function generateOnce(p, model, { prompt, system, json, maxTokens, temperature, level, signal, onWait, images, thinking: wantThinking, retries, search, session, notesHtml, singleRequest, attachments = [], history = [], bundle = false }) {
  const base = trim(p.baseUrl);
  if (isBridge(p)) {
    // Slow, serialised backends (a browser / a CLI process): one retry at most, and no thinking-budget games.
    const lv = level && ['low', 'medium', 'high', 'xhigh', 'max'].includes(level) ? level : undefined;
    const effort = ['claudecli', 'codexcli'].includes(p.type) ? (wantThinking ? lv : undefined) : undefined;
    const progressId = p.type === 'geminiweb' && onWait ? crypto.randomUUID() : undefined;
    const progressAbort = new AbortController();
    let timer;
    const started = Date.now();
    const progress = async () => {
      try {
        const res = await fetch(`${base}/progress/${progressId}`, {
          headers: authHeaders(p), signal: AbortSignal.any([progressAbort.signal, AbortSignal.timeout(2000)])
        });
        const data = res.ok ? await res.json() : {};
        if (data.message && !progressAbort.signal.aborted && !signal?.aborted) {
          onWait(`${data.message} · ${Math.floor((Date.now() - started) / 1000)} s elapsed`);
        }
      } catch { /* Progress is optional and older bridges may not serve it. */ }
      finally { if (!progressAbort.signal.aborted && !signal?.aborted) timer = setTimeout(progress, 2000); }
    };
    if (progressId) {
      onWait('Sending request to the Gemini bridge');
      timer = setTimeout(progress, 1000);
    }
    try {
      const res = await gfetch(`${base}/generate`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backend: { claudecli: 'claude-cli', codexcli: 'codex-cli', geminiweb: 'gemini-web' }[p.type], model, prompt, system, images, attachments, history: session ? [] : history, json: !!json, effort, maxTokens, progressId, session, search: !!search, notesHtml, bundle: !!bundle && p.type === 'claudecli' })
      }, p, signal, onWait, { retries: Math.min(retries, 1) });
      const d = await res.json();
      return { text: d.text || '', session: d.session, truncated: !!d.truncated, usage: { in: d.usage?.in || 0, out: d.usage?.out || 0 } };
    } finally {
      progressAbort.abort();
      clearTimeout(timer);
    }
  }
  if (p.type === 'gemini') {
    const generationConfig = { temperature, maxOutputTokens: maxTokens };
    if (json) { generationConfig.responseMimeType = 'application/json'; if (typeof json === 'object') generationConfig.responseSchema = json; }
    // wantThinking: the strong writer may think a little (better structure); everything else stays minimal.
    const thinking = thinkingFor(model, level, { minimal: !wantThinking });
    if (thinking) generationConfig.thinkingConfig = thinking;
    // an image may carry a `label` ("F12 at 03:20"): it goes as a text part right BEFORE its image, so a model that gets
    // hundreds of pictures never has to count them to know which is which
    const current = { prompt, images, attachments };
    const hasFiles = attachments.length > 0 || history.some((h) => h.attachments?.length);
    const send = async (inline) => {
      const body = { contents: conversation(history, current, (t) => geminiTurn(t, inline), (text) => ({ role: 'model', parts: [{ text }] })), generationConfig };
      if (system) body.systemInstruction = { parts: [{ text: system }] };
      if (search) body.tools = [{ google_search: {} }];
      const res = await gfetch(`${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      }, p, signal, onWait, { retries, keep400: !inline && hasFiles });
      if (res.ok) return readGemini(await res.json());
      return null; // 400 with a file part: the model takes no files, send the same text inline
    };
    return (await send(false)) || (await send(true));
  }

  if (p.type === 'anthropic') {
    const current = { prompt, images, attachments };
    let res;
    const hasFiles = attachments.length > 0 || history.some((h) => h.attachments?.length);
    for (const inline of hasFiles ? [false, true] : [true]) {
      const body = { model, max_tokens: maxTokens, temperature, messages: conversation(history, current, (t) => anthropicTurn(t, inline, true), (text) => ({ role: 'assistant', content: text })) };
      if (system) body.system = system;
      if (search) body.tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }];
      res = await gfetch(`${base}/v1/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      }, p, signal, onWait, { retries, keep400: !inline });
      if (res.ok) break;
    }
    const d = await res.json();
    const textParts = (d.content || []).filter(c => c.type === 'text');
    return { text: textParts.map(c => c.text || '').join(''), ...(search ? { sources: textParts.flatMap(c => c.citations || []).filter(c => c.type === 'web_search_result_location') } : {}),
      truncated: d.stop_reason === 'max_tokens', usage: { in: d.usage?.input_tokens || 0, out: d.usage?.output_tokens || 0 } };
  }

  // OpenAI-compatible. Servers disagree about parameter names, so adapt on a 400.
  const body = {
    model,
    messages: [...(system ? [{ role: 'system', content: system }] : []), ...conversation(history, { prompt, images, attachments }, openaiTurn, (text) => ({ role: 'assistant', content: text }))],
    temperature,
    max_tokens: maxTokens
  };
  if (json) body.response_format = { type: 'json_object' };
  if (search) body.plugins = [{ id: 'web', max_results: 3 }];
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await gfetch(`${base}/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    }, p, signal, onWait, { keep400: true, retries });
    if (res.ok) {
      const d = await res.json();
      const message = d.choices?.[0]?.message;
      return { text: message?.content || '', ...(search ? { sources: (message?.annotations || []).map(a => a.url_citation || a) } : {}),
        truncated: d.choices?.[0]?.finish_reason === 'length', usage: { in: d.usage?.prompt_tokens || 0, out: d.usage?.completion_tokens || 0 } };
    }
    const err = await apiError(res, p);
    if (singleRequest) throw err;
    const m = err.message;
    if (/max_completion_tokens/.test(m) && body.max_tokens != null) { body.max_completion_tokens = body.max_tokens; delete body.max_tokens; continue; }
    if (/temperature/.test(m) && 'temperature' in body) { delete body.temperature; continue; }
    if (/response_format|json_object/.test(m) && body.response_format) { delete body.response_format; continue; }
    throw err;
  }
  throw new Error(`${p.name} kept rejecting the request parameters.`);
}

/** Text and usage out of a Gemini generateContent response. */
export function readGemini(data) {
  const cand = data.candidates?.[0];
  if (!cand) {
    const reason = data.promptFeedback?.blockReason;
    throw new Error(`Gemini returned no answer${reason ? ` (blocked: ${reason})` : ''}.`);
  }
  const text = (cand.content?.parts || []).filter((x) => !x.thought).map((x) => x.text || '').join('');
  const u = data.usageMetadata || {};
  const sources = (cand.groundingMetadata?.groundingChunks || []).filter(c => c.web?.uri).map(c => ({ url: c.web.uri, title: c.web.title }));
  return { text, ...(sources.length ? { sources } : {}), finishReason: cand.finishReason, truncated: cand.finishReason === 'MAX_TOKENS', usage: { in: u.promptTokenCount || 0, out: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) } };
}

/**
 * Work out which service an API key belongs to, from its prefix, and load its models.
 * The key is sent only to services whose key format matches, so a key is never tried against
 * every provider. Returns null when the prefix is unknown (then the URL must be entered by hand).
 * @param {string} key
 * @returns {Promise<{name:string,type:string,baseUrl:string,models:string[]}|null>}
 */
export async function detectProvider(key) {
  const candidates = KNOWN_SERVICES.filter((s) => s.prefix.test(key));
  for (const s of candidates) {
    try {
      const models = await listModels({ name: s.name, type: s.type, baseUrl: s.base, apiKey: key }, AbortSignal.timeout(8000));
      return { name: s.name, type: s.type, baseUrl: s.base, models };
    } catch { /* wrong service for this key: try the next one with the same prefix */ }
  }
  return null;
}

/**
 * Fetch questions from any open page (quiz, assignment, test, worked example) for the practice paper.
 * The user picks a tab in the dialog and either DRAGS OVER THE QUESTION AREA on that page (scroll and add more areas) or reads the
 * whole page. Nothing is sent anywhere from here: the text and pictures only fill the dialog's "assignment" inputs, and the practice
 * model sees them when the paper is generated. The page-side code (reading, overlay) is lib/page-extract.js, injected on demand.
 * Pictures that are really equations, tables or plain text are read locally with OCR and replaced by their text (`distillCapture`),
 * so only the diagrams that the questions need stay as images.
 */

const MAX_IMAGES = 40; // per selected area (a tall, scrolled selection holds several questions); useless ones are skipped afterwards
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

/** Tabs the user can capture from (web pages and local files), newest-used first. */
export async function listCaptureTabs() {
  if (!globalThis.chrome?.tabs) return [];
  const here = location.origin;
  const tabs = await chrome.tabs.query({});
  return tabs.filter(t => t.id != null && /^(https?|file):/i.test(t.url || '') && !String(t.url).startsWith(here))
    .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))
    .map(t => ({ id: t.id, title: t.title || t.url, url: t.url, active: t.active }));
}

async function svgToPng(svg, w, h) {
  const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  const img = new Image();
  img.src = url;
  await img.decode();
  const scale = Math.min(2, 1600 / Math.max(w, h, 1));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
}

const dataUrlBlob = async dataUrl => await (await fetch(dataUrl)).blob();

/**
 * Capture the question text and pictures of one open tab (all frames: quiz players often live in an iframe).
 * @returns {Promise<{ title: string, url: string, text: string, files: File[], missing: number }>}
 */
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Bring the tab to the front, run `work(tab)` (screenshots need a visible tab), then hand the screen back to the notes page. */
async function withTabShown(tabId, work) {
  const tab = await chrome.tabs.get(tabId);
  const here = await chrome.tabs.getCurrent().catch(() => null);
  await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  await pause(600); // let the tab paint
  try {
    return await work(tab);
  } finally {
    // Hand the screen back to the notes page.
    if (here?.id != null) {
      await chrome.tabs.update(here.id, { active: true }).catch(() => {});
      await chrome.windows.update(here.windowId, { focused: true }).catch(() => {});
    }
  }
}

/** Screenshot of the tab's visible area: the last-resort fallback when nothing on the page can be read. */
const screenshotTab = tabId => withTabShown(tabId, async tab => {
  const url = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  return { title: tab.title || tab.url, url: tab.url, file: new File([await dataUrlBlob(url)], 'Captured screenshot.png', { type: 'image/png' }) };
});

/**
 * Crop each given picture (by its data-v2s-img tag, top frame only) out of a screenshot of the visible tab: the picture exactly as the
 * user sees it, even when its file cannot be downloaded (signed or cookie-bound URLs, cross-origin pictures). Resolves one Blob|null per tag.
 */
const cropElements = (tabId, tags) => withTabShown(tabId, async tab => {
  const run = (func, args = []) => chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func, args }).then(r => r[0]?.result);
  const scroll = await run(() => ({ x: scrollX, y: scrollY }));
  const blobs = [];
  try {
    for (const tag of tags) {
      try {
        const r = await run(tag => {
          const el = document.querySelector('[data-v2s-img="' + tag + '"]');
          if (!el) return null;
          el.scrollIntoView({ block: 'center', inline: 'center' });
          const b = el.getBoundingClientRect();
          return { x: b.left, y: b.top, w: b.width, h: b.height, vw: innerWidth };
        }, [tag]);
        if (!r || r.w < 10 || r.h < 10) { blobs.push(null); continue; }
        await pause(350);
        const shot = await createImageBitmap(await dataUrlBlob(await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' })));
        const k = shot.width / r.vw;
        const sx = Math.max(0, Math.round(r.x * k)), sy = Math.max(0, Math.round(r.y * k));
        const sw = Math.min(shot.width - sx, Math.round(r.w * k)), sh = Math.min(shot.height - sy, Math.round(r.h * k));
        if (sw < 10 || sh < 10) { shot.close(); blobs.push(null); continue; }
        const canvas = document.createElement('canvas');
        canvas.width = sw; canvas.height = sh;
        canvas.getContext('2d').drawImage(shot, sx, sy, sw, sh, 0, 0, sw, sh);
        shot.close();
        blobs.push(await new Promise(resolve => canvas.toBlob(resolve, 'image/png')));
      } catch { blobs.push(null); }
    }
  } finally {
    if (scroll) await run(s => scrollTo(s.x, s.y), [scroll]).catch(() => {});
  }
  return blobs;
});

/** Bring the tab forward and let the user drag over the question area(s). Resolves the regions, or null when they cancel. */
async function pickRegions(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const here = await chrome.tabs.getCurrent().catch(() => null);
  await chrome.scripting.executeScript({ target: { tabId }, files: ['lib/page-extract.js'] });
  await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  try {
    const [first] = await chrome.scripting.executeScript({ target: { tabId }, func: (a, b) => globalThis.__v2sPick(a, b), args: [MAX_IMAGES, MAX_IMAGE_BYTES] });
    return first?.result || null;
  } finally {
    // Back to the notes page, where the dialog is waiting.
    if (here?.id != null) {
      await chrome.tabs.update(here.id, { active: true }).catch(() => {});
      await chrome.windows.update(here.windowId, { focused: true }).catch(() => {});
    }
  }
}

/**
 * @param {number} tabId
 * @param {{ pick?: boolean }} options pick: the user drags over the area(s) to fetch; else the whole page (all frames) is read.
 * @returns {Promise<{ title: string, url: string, text: string, files: File[], missing: number, screenshot?: boolean } | null>} null = cancelled
 */
export async function captureFromTab(tabId, { pick = false } = {}) {
  if (!globalThis.chrome?.scripting) throw new Error('Page capture is only available inside the extension.');
  let frames = [], readError = '';
  try {
    if (pick) {
      const picked = await pickRegions(tabId);
      if (!picked) return null;
      frames = picked.regions.map(result => ({ result, frameId: 0 }));
    } else {
      await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['lib/page-extract.js'] });
      frames = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: (a, b) => globalThis.__v2sExtract(a, b, null), args: [MAX_IMAGES, MAX_IMAGE_BYTES] });
    }
  } catch (error) {
    readError = error.message || String(error);
  }
  const parts = frames.map(f => f.result && { ...f.result, frameId: f.frameId }).filter(r => r && (r.text.length > 15 || r.images.length));
  if (!parts.length && pick) throw new Error('Nothing readable was selected' + (readError ? ' (' + readError + ')' : '') + '. Try again, or use "Whole page".');
  if (!parts.length) {
    // Nothing readable: fall back to a picture of what is on screen.
    let shot;
    try { shot = await screenshotTab(tabId); } catch (error) {
      throw new Error('Could not read that page' + (readError ? ' (' + readError + ')' : '') + ' or take a screenshot of it: ' + (error.message || error));
    }
    return { title: shot.title, url: shot.url, text: '[Captured image 1: screenshot of the visible page; read all questions from it]', files: [shot.file], missing: 0, screenshot: true };
  }
  // Drop frames whose text is already inside a bigger frame (a page that embeds its own copy).
  const seen = new Set();
  const unique = pick ? parts : parts.filter(p => { const k = p.text.slice(0, 400); if (seen.has(k)) return false; seen.add(k); return true; });
  const files = [];
  let missing = 0;
  const texts = [];
  for (const part of unique) {
    let text = part.text;
    const names = new Map();
    const failed = [];
    for (const [i, image] of part.images.entries()) {
      let blob = null;
      try {
        if (image.svg) blob = await svgToPng(image.svg, image.w || 300, image.h || 200);
        else if (image.dataUrl) blob = await dataUrlBlob(image.dataUrl);
        else if (image.src) {
          // Extension pages may fetch any host in host_permissions without CORS.
          const res = await fetch(image.src, { credentials: 'include' });
          const b = await res.blob();
          if (b.size <= MAX_IMAGE_BYTES) blob = b;
        }
      } catch { blob = null; }
      if (blob && !/^image\/(png|jpeg|webp|gif|bmp)$/.test(blob.type)) {
        try {
          const bitmap = await createImageBitmap(blob);
          const canvas = document.createElement('canvas');
          canvas.width = bitmap.width; canvas.height = bitmap.height;
          canvas.getContext('2d').drawImage(bitmap, 0, 0);
          bitmap.close();
          blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
        } catch { blob = null; }
      }
      const n = files.length + 1;
      if (!blob) { failed.push(i); continue; }
      const type = blob.type === 'image/gif' || blob.type === 'image/bmp' ? 'image/png' : blob.type;
      const name = `Captured image ${n}.${type.split('/')[1].replace('jpeg', 'jpg')}`;
      files.push(new File([blob], name, { type }));
      names.set(i + 1, n);
    }
    // Pictures whose file could not be downloaded: crop exactly that picture out of a screenshot of the page.
    if (failed.length) {
      const crops = part.frameId === 0
        ? await cropElements(tabId, failed.map(i => part.images[i].tag)).catch(() => failed.map(() => null)) : failed.map(() => null);
      failed.forEach((i, k) => {
        if (!crops[k]) { missing++; names.set(i + 1, null); return; }
        const n = files.length + 1;
        files.push(new File([crops[k]], 'Captured image ' + n + '.png', { type: 'image/png' }));
        names.set(i + 1, n);
      });
    }
    // Renumber the in-text markers to the global numbering used by the file names ("Captured image N").
    text = text.replace(/\[Captured image (\d+)(: [^\]]*)?\]/g, (_, k, alt) => {
      const n = names.get(Number(k));
      return n ? `[Captured image ${n}${alt || ''}]` : `[Image not captured${alt || ''}]`;
    });
    texts.push(text);
  }
  const first = unique[0];
  let screenshot = false, text = texts.join('\n\n----\n\n');
  // Remove the temporary tags from the page.
  chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => document.querySelectorAll('[data-v2s-img]').forEach(e => e.removeAttribute('data-v2s-img')) }).catch(() => {});
  if (missing && !pick) {
    // A picture could neither be downloaded nor cropped: add a screenshot of the visible page so the AI still sees it.
    try {
      const shot = await screenshotTab(tabId);
      files.push(shot.file);
      text += '\n\n[Captured image ' + files.length + ': screenshot of the visible page, because ' + missing + ' picture(s) above could not be downloaded]';
      screenshot = true;
    } catch { /* keep the text */ }
  }
  return { title: first.title, url: first.url, text, files, missing, screenshot };
}

/**
 * Quick local OCR of every captured picture, so only what a question really needs stays an image:
 * - an equation or plain text picture (readable, confident OCR) becomes TEXT in the question and the picture is dropped;
 * - a table is read as text too; the picture stays only when the OCR is not confident enough to trust the digits;
 * - a diagram / chart / photo stays as a picture, with the labels OCR found added as text.
 * Best effort: when OCR is unavailable every picture is kept as it is.
 * @returns {Promise<{ text: string, files: File[], dropped: number }>}
 */
export async function distillCapture({ text, files }, onStatus = () => {}) {
  if (!files.length) return { text, files, dropped: 0 };
  let ocrImage, closeOcr, analyzeFrame, ocrTable, looksRuled;
  try {
    ({ ocrImage, closeOcr } = await import('./ocr.js'));
    ({ analyzeFrame } = await import('./framekind.js'));
    ({ ocrTable, looksRuled } = await import('./table-ocr.js'));
  } catch { return { text, files, dropped: 0 }; }
  const kept = [];
  let dropped = 0;
  try {
    for (const [i, file] of files.entries()) {
      onStatus('Reading captured image ' + (i + 1) + ' of ' + files.length + ' locally');
      const n = Number(/Captured image (\d+)/.exec(file.name)?.[1] || i + 1);
      const marker = new RegExp(String.raw`\[Captured image ${n}(?::[^\]]*)?\]`);
      // A table picture is rebuilt as a real Markdown table (grid detection + one OCR pass); plain OCR cannot do tables.
      const asTable = async () => {
        const table = await ocrTable(file).catch(() => null);
        if (!table) return false;
        const sure = table.conf >= 80 && table.minConf >= 50; // every cell read confidently: the picture is no longer needed
        text = text.replace(marker, m => (sure ? '' : m + '\n') + '[Table read from image ' + n + ' by OCR' + (sure ? '' : ' (picture attached; check the digits against it)') + ']\n' + table.markdown + '\n[end of table]');
        if (sure) dropped++; else kept.push(file);
        return true;
      };
      if (await looksRuled(file).catch(() => false) && await asTable()) continue;
      const ocr = await ocrImage(file).catch(() => null);
      const visual = ocr ? await analyzeFrame(file, ocr).catch(() => null) : null;
      const kinds = visual?.kinds || [];
      const clean = (ocr?.text || '').trim();
      if (!ocr || !clean) { kept.push(file); continue; }
      const isDiagram = kinds.includes('diagram');
      const isTable = kinds.includes('table');
      if (isTable && !isDiagram && await asTable()) continue; // a borderless table
      const asText = !isDiagram && ocr.conf >= (isTable ? 92 : 80) && ocr.words >= 1;
      if (asText) {
        text = text.replace(marker, () => '[Image ' + n + ' read as ' + (isTable ? 'a table' : 'text/equation') + ' by OCR; it may contain small reading errors]\n' + clean + '\n[end of image ' + n + ']');
        dropped++;
        continue;
      }
      kept.push(file);
      text = text.replace(marker, m => m + '\n[Text read from image ' + n + ': ' + clean.replace(/\s+/g, ' ').slice(0, 600) + ']');
    }
  } finally { await closeOcr?.().catch(() => {}); }
  return { text, files: kept, dropped };
}

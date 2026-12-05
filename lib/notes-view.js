/**
 * The notes view shared by the finished-notes page (results.html) and the library page (library-open.html): load a saved lecture and
 * its figures, draw it, keep the editor and the assistant attached, and let everything go when another lecture is opened.
 * Neither page carries its own copy of this. Figures are object URLs that live only while a lecture is open.
 */
import { getResult, getFrame, putResult } from './db.js';
import { inkMask, safeCropBox } from './crop.js';
import { dedupeSavedFigures, resolveFrameRefs, movedLog, FIGURE_CHECK } from './figure-dedupe.js';
import { addLogEntries } from './process-log.js';

/**
 * Notes saved before the repeated-figure check (or by an older version of it) are checked once when opened: the same slide shown
 * several times (handwriting added, the presenter moved, a crop and the whole frame) keeps one figure, later ones link to it.
 * The change is saved, and what was merged is listed in the lecture's processing log.
 */
async function withoutRepeatedFigures(key, result) {
  if (result.figureCheck >= FIGURE_CHECK || !result.summary_markdown) return result;
  try {
    const done = await dedupeSavedFigures(result, name => getFrame(key + '/' + name));
    const next = { ...done.result }, groups = done.groups;
    // "in F107": a frame id the reader cannot use. In a single lecture the id is the frame's index (a link when it is shown);
    // combined notes renumbered their frames, so there the id only becomes "the slide".
    const shown = new Map(result.source === 'combined' ? [] : (next.frames || []).filter(f => f.filename).map(f => [Number(f.index), f.filename]));
    const refs = (next.summary_markdown.match(/\bF\d{2,4}\b/g) || []).length;
    next.summary_markdown = resolveFrameRefs(next.summary_markdown, n => (shown.has(n) ? { file: shown.get(n) } : null));
    const lines = [...groupLog(result, groups), ...movedLog(done.moved)];
    if (!result.processLog) lines.push(...ocrLog(result));
    if (refs) lines.push(`${refs} mention(s) of internal frame ids (like "F107") in the text were turned into figure links or plain words.`);
    const checked = addLogEntries({ ...next, figureCheck: FIGURE_CHECK }, lines);
    await putResult(checked);
    return checked;
  } catch (error) {
    console.warn('Repeated-figure check failed', error);
    return result;
  }
}

/** Older notes have no processing log, but their source record keeps the text read from every slide (OCR): list it. */
function ocrLog(result) {
  const out = [];
  const combined = result.source === 'combined';
  for (const block of String(result.sourceRecord || '').split(/^FRAME OCR\s*$/m).slice(1)) {
    for (const m of block.split(/^TRANSCRIPT\s*$/m)[0].matchAll(/^F\d+ \(([\d:]+)\)\n([\s\S]*?)(?=^F\d+ \([\d:]+\)$|^\d+:\d+–|\n\n\n|(?![\s\S]))/gm)) {
      const text = m[2].replace(/\s+/g, ' ').trim();
      if (text) out.push(`${m[1]}${combined ? ' (time in its batch of videos)' : ''} — “${text.length > 280 ? text.slice(0, 279) + '…' : text}”`);
    }
  }
  return out.length ? ['## Text read from the slides (OCR)', ...out.slice(0, 1500)] : [];
}

/** Log lines for merged figures, by the numbers the reader saw before the merge. */
function groupLog(before, groups) {
  const fig = new Map((before.frames || []).map(f => [f.filename, f]));
  const name = file => { const f = fig.get(file); return f ? `Figure ${f.figure}${f.time ? ` (${f.time}${f.sourceVideo ? `, ${f.sourceVideo}` : ''})` : ''}` : file; };
  return groups.map(g => `Repeated figure: ${g.members.filter(m => m !== g.keep).map(name).join(', ')} showed the same slide as ${name(g.keep)}, which is kept${g.uncrop ? ' uncropped, because its handwriting lies outside the picture' : ''}.`);
}
import { lectureHtml } from './lecture-layout.js';
import { createNotesStore } from './notes-store.js';
import { mountEditor } from './notes-editor.js';
import { bindVisuals } from './textbook-visuals.js';
import { renderMarkdown } from './md.js';

/** Look and feel of callouts, figures and math: shared by the panel and the standalone export. */
export const NOTES_CSS = `
.contents {break-after:page} .snapshot,.math-note-row {display:grid;grid-template-columns:55% 42%;gap:3%} .math-note-row>p {border-left:1px solid #aab7bd;padding-left:12px}.page-ref {display:inline;font-size:.9em}.page-ref::after {content:"";} .figure-pair {display:grid;grid-template-columns:1fr 1fr;gap:12px;break-inside:avoid} figure {margin:10px 0} figure img {max-height:145mm;object-fit:contain} figcaption,.topic-ref {font-size:.85em;color:#475963}.banner-meta {color:#465762}.slide-ocr,.watch-out,.quick-check,.extra-context {display:block;border-left:3px solid #486876;padding:6px 12px;margin:8px 0;background:#f5f7f7}.extra-context {border-color:#a17439}.slide-ocr strong {display:block;font-size:.7em;letter-spacing:.06em}.math-note-row,figure,.slide-ocr,.watch-out,tr {break-inside:avoid} h2,h3 {break-after:avoid} @page {size:A4;margin:16mm}
a.fig-link { font-weight: 600; } figure.fig-flash { animation: fig-flash 1.6s ease-out; } @keyframes fig-flash { 0%, 40% { outline: 3px solid #e08a1e; outline-offset: 4px; } 100% { outline: 3px solid transparent; outline-offset: 4px; } }
blockquote.callout { margin: 12px 0; padding: 6px 12px; border: 0; border-left: 6px solid #000; background: #f2f2f2; }
.inline-explanation { margin: 8px 0 14px; padding: 6px 12px; border: 1px solid #829aa3; border-left: 3px solid #466c7a; background: #f2f7f8; break-inside: avoid; }
.inline-explanation p { margin: 4px 0; }
@media print { p:has(+ .inline-explanation), ul:has(+ .inline-explanation), ol:has(+ .inline-explanation), .slide-ocr:has(+ .inline-explanation) { break-after: avoid; } }
blockquote.callout > p:first-child > strong:first-child { display: inline-block; background: #000; color: #fff; padding: 1px 7px; margin-right: 6px; font: 800 10px/1.7 ui-monospace, Consolas, monospace; letter-spacing: .1em; text-transform: uppercase; }
blockquote.callout p { margin: 4px 0; }
blockquote.c-extra { border-left-style: dashed; }
blockquote.c-check { border-left-style: dotted; }
.katex-block { overflow-x: auto; overflow-y: hidden; margin: 10px 0; padding: 6px 4px; border-top: 1px solid #000; border-bottom: 1px solid #000; text-align: center; }
.math .katex { font-size: 1.14em; }
.katex-block .katex { font-size: 1.22em; }
.math-note-row { display: block; }
.math-unavailable { overflow-wrap: anywhere; white-space: pre-wrap; }
.katex .katex-mathml { user-select: none; }
p.practice-answer { border-top: 1px solid #87939b; padding-top: 6px; margin-top: 12px; break-after: avoid; }
p.practice-answer > strong:first-child { font-size: 1.05em; }
p.practice-part { color: #314752; margin-top: 14px; break-after: avoid; }
`;

const CROP_KEY = 'vid2study:crop';
/** Is "Crop figures" on? (default yes; the choice is remembered) */
export const cropPreferred = () => { try { return localStorage.getItem(CROP_KEY) !== '0'; } catch { return true; } };

/** The part of a frame inside `box` ({x,y,w,h} fractions) as a JPEG, or null when it would be too small to be a picture. */
export async function cropBlob(blob, asked) {
  const bitmap = await createImageBitmap(blob);
  try {
    // the model's box is grown so that no drawing or line of writing is cut through (lib/crop.js); null = show the whole frame
    const probe = document.createElement('canvas');
    probe.width = Math.min(480, bitmap.width); probe.height = Math.max(1, Math.round(bitmap.height * probe.width / bitmap.width));
    const look = probe.getContext('2d', { willReadFrequently: true });
    look.drawImage(bitmap, 0, 0, probe.width, probe.height);
    const box = safeCropBox(inkMask(look.getImageData(0, 0, probe.width, probe.height).data, probe.width, probe.height), probe.width, probe.height, asked);
    if (!box) return null;
    const sx = Math.round(box.x * bitmap.width), sy = Math.round(box.y * bitmap.height);
    const sw = Math.min(bitmap.width - sx, Math.round(box.w * bitmap.width)), sh = Math.min(bitmap.height - sy, Math.round(box.h * bitmap.height));
    if (sw < 40 || sh < 40) return null;
    const canvas = document.createElement('canvas');
    canvas.width = sw; canvas.height = sh;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
    // The model's box is a little generous: trim the uniform slide-colour margin (rows / columns with almost no pixel unlike the corners),
    // so the picture itself fills the crop. Never trims more than the margin; a picture on a similar colour is simply left as it is.
    const d = ctx.getImageData(0, 0, sw, sh).data;
    const px = (x, y) => (y * sw + x) * 4;
    const corners = [px(0, 0), px(sw - 1, 0), px(0, sh - 1), px(sw - 1, sh - 1)].map(i => [d[i], d[i + 1], d[i + 2]]);
    const bg = [0, 1, 2].map(c => corners.map(v => v[c]).sort((a, b) => a - b)[1]); // median of the corners
    const differs = (x, y) => { const i = px(x, y); return Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]) > 60; };
    const rowHas = y => { let n = 0; for (let x = 0; x < sw; x++) if (differs(x, y) && ++n >= 3) return true; return false; };
    const colHas = x => { let n = 0; for (let y = 0; y < sh; y++) if (differs(x, y) && ++n >= 3) return true; return false; };
    let t = 0, b = sh - 1, l = 0, r = sw - 1;
    while (t < b && !rowHas(t)) t++;
    while (b > t && !rowHas(b)) b--;
    while (l < r && !colHas(l)) l++;
    while (r > l && !colHas(r)) r--;
    const m = 4; // keep a few pixels of margin
    t = Math.max(0, t - m); l = Math.max(0, l - m); b = Math.min(sh - 1, b + m); r = Math.min(sw - 1, r + m);
    if (r - l + 1 >= 40 && b - t + 1 >= 40 && (r - l + 1) * (b - t + 1) < sw * sh * 0.97) {
      const out = document.createElement('canvas');
      out.width = r - l + 1; out.height = b - t + 1;
      out.getContext('2d').drawImage(canvas, l, t, out.width, out.height, 0, 0, out.width, out.height);
      return await new Promise(resolve => out.toBlob(resolve, 'image/jpeg', 0.92));
    }
    return await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.92));
  } finally { bitmap.close?.(); }
}

/** LaTeX -> HTML with KaTeX. Returns null (plain-text fallback) when a formula cannot be rendered. */
export function renderMath(tex, display) {
  const katex = window.katex;
  if (!katex) return null;
  const html = katex.renderToString(tex, { displayMode: display, throwOnError: false, trust: false });
  return html.includes('katex-error') ? null : html;
}


/**
 * @param {{ out: HTMLElement, toast?: (msg: string) => void, onDraw?: (result: object) => void }} options
 * onDraw runs after every draw (opening, an edit, undo, redo) with the current result.
 */
export function createNotesView({ out, toast = () => {}, onDraw = () => {} }) {
  /** filename -> Blob of the open lecture (exports read this same map) */
  const images = new Map();
  const originals = new Map(), cropped = new Map(); // whole frames / cropped copies, by filename
  let cropOn = cropPreferred();
  const listeners = new Set();
  let result = null, key = null, store = null, editor = null, assistant = false;
  let urls = [], blobUrls = new Map(), nameOfUrl = new Map();
  // "Same picture as Figure n": scroll to that figure inside the page (the library uses the address hash for its own routes)
  out.addEventListener('click', event => {
    const link = event.target.closest?.('a.fig-link');
    if (!link) return;
    event.preventDefault();
    const target = out.querySelector(link.getAttribute('href'));
    if (!target) return;
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    target.classList.remove('fig-flash'); void target.offsetWidth; target.classList.add('fig-flash');
  });

  const draw = () => {
    out.innerHTML = lectureHtml(result, result.summary_markdown, { imageSrc: src => blobUrls.get(src.replace(/^images\//, '')) || src, math: renderMath });
    bindVisuals(out);
    editor?.refresh();
    onDraw(result);
  };
  // one stable store for the editor and the assistant; it points at the open lecture's store
  const proxy = {
    commit: (change, pictures) => store.commit(change, pictures),
    undo: () => store.undo(),
    redo: () => store.redo(),
    canUndo: () => !!store?.canUndo(),
    canRedo: () => !!store?.canRedo(),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
  };

  /** Point `images` (what the page and every export read) and the object URLs at the whole frames or at their cropped copies. */
  function showImages() {
    for (const u of urls) URL.revokeObjectURL(u);
    urls = []; blobUrls = new Map(); nameOfUrl = new Map();
    images.clear();
    for (const [name, whole] of originals) {
      const blob = cropOn && cropped.get(name) || whole;
      images.set(name, blob);
      const u = URL.createObjectURL(blob);
      urls.push(u); blobUrls.set(name, u); nameOfUrl.set(u, name);
    }
  }

  /** The "Crop figures" switch: cropped copies where the model found the picture, else the whole frame. */
  function setCrop(on) {
    cropOn = !!on;
    try { localStorage.setItem(CROP_KEY, cropOn ? '1' : '0'); } catch { /* private mode */ }
    if (!result) return;
    showImages();
    draw();
  }

  function release() {
    for (const u of urls) URL.revokeObjectURL(u);
    urls = []; blobUrls = new Map(); nameOfUrl = new Map();
    images.clear(); originals.clear(); cropped.clear();
    editor?.toggle(false);
    result = null; key = null; store = null;
    out.replaceChildren();
  }

  /** Open the saved lecture `lectureKey`. Resolves to its result, or null when it is not saved in this browser. */
  async function open(lectureKey) {
    release();
    let found = await getResult(lectureKey);
    if (!found) return null;
    found = await withoutRepeatedFigures(lectureKey, found);
    key = lectureKey; result = found;
    for (const f of result.frames) {
      if (!f.filename) continue;
      const blob = await getFrame(key + '/' + f.filename);
      if (!blob) continue;
      originals.set(f.filename, blob);
      // The vision model said where the one real picture sits inside a slide: a cropped copy (no slide text, no presenter box) is made
      // once, and the "Crop figures" switch chooses which copy the page, the PDF, the HTML and the zip use. A failed crop keeps the whole frame.
      if (f.crop) { const piece = await cropBlob(blob, f.crop).catch(() => null); if (piece) cropped.set(f.filename, piece); }
    }
    showImages();
    draw();
    // editing (by hand or through the assistant) goes through one store: one undo / redo history, both copies of the notes kept in step
    store = createNotesStore({ key, read: () => result, redraw: async next => {
      result = next;
      await loadNewFrames(next);
      if (result === next) draw();
    } });
    store.subscribe(() => { for (const fn of listeners) fn(); });
    editor ||= mountEditor({ root: out, read: () => result, store: proxy, fileOf: img => nameOfUrl.get(img.currentSrc || img.src), toast });
    if (!assistant) {
      assistant = true;
      import('./textbook-assistant.js')
        .then(({ mountAssistant }) => mountAssistant({ root: out, read: () => result, store: proxy, preview: md => renderMarkdown(md, { math: renderMath }) }))
        .catch(error => { assistant = false; toast('The notes assistant could not start: ' + error.message); });
    }
    for (const fn of listeners) fn();
    return result;
  }

  /** Pictures added after the lecture was opened (a web picture from the assistant): load them and draw again. */
  async function loadNewFrames(next) {
    let added = false;
    for (const f of next.frames || []) {
      if (!f.filename || originals.has(f.filename)) continue;
      const blob = await getFrame(key + '/' + f.filename).catch(() => null);
      if (result !== next) return;
      if (blob) { originals.set(f.filename, blob); added = true; }
    }
    if (added && result === next) showImages();
  }

  /** Show a result that a tool (Fix formatting, practice paper) has just saved for the open lecture. */
  function update(next) { if (next && next.key === key) { result = next; draw(); } }

  /** Wire the Edit / Undo / Redo buttons of a toolbar to this view. */
  function wireEditBar({ edit, undo, redo }) {
    const sync = () => { undo.disabled = !proxy.canUndo(); redo.disabled = !proxy.canRedo(); };
    proxy.subscribe(sync);
    const guard = work => async () => { try { await work(); } catch (error) { toast(error.message || String(error)); } };
    undo.addEventListener('click', guard(() => proxy.undo()));
    redo.addEventListener('click', guard(() => proxy.redo()));
    edit.addEventListener('click', () => {
      if (!editor) return;
      const on = editor.toggle();
      edit.setAttribute('aria-pressed', String(on));
      edit.classList.toggle('on', on);
      edit.textContent = on ? 'Done editing' : 'Edit notes';
      undo.hidden = redo.hidden = !on;
      sync();
    });
    return sync;
  }

  return {
    open, release, update, wireEditBar, setCrop, images, store: proxy,
    get hasCrops() { return cropped.size > 0; }, get cropOn() { return cropOn; },
    get result() { return result; }, get key() { return key; }
  };
}

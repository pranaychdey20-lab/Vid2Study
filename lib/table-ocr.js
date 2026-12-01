/**
 * Picture of a table -> Markdown table, locally and fast (one OCR call).
 * Why plain OCR fails on tables: the ruled grid looks like a drawing to Tesseract's layout analysis (a few cells come back, no rows or
 * columns), and its output is a flat list of lines. So:
 *   1. findGrid       detect the long horizontal / vertical ruling lines on the picture (pure, on a grey-level array);
 *   2. ocrTable       erase those lines, OCR the clean picture in sparse-text mode (psm 11) for word boxes;
 *   3. tableFromWords put every word in the cell its position falls in (the grid, or, for borderless tables, gaps between rows / columns).
 * The pure parts (findGrid, tableFromWords) are tested in tests/cases/tableocr.mjs.
 */

const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };

/** Longest run of dark pixels per row (axis 'x') or per column (axis 'y'), as an array. */
function longestRuns(dark, w, h, alongX) {
  const n = alongX ? h : w, len = alongX ? w : h;
  const runs = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    let best = 0, cur = 0;
    for (let j = 0; j < len; j++) {
      if (dark[alongX ? i * w + j : j * w + i]) { cur++; if (cur > best) best = cur; } else cur = 0;
    }
    runs[i] = best;
  }
  return runs;
}

/** Positions (centre, thickness) of the groups of consecutive indexes whose run is at least `min`. */
function lineGroups(runs, min) {
  const out = [];
  let start = -1;
  for (let i = 0; i <= runs.length; i++) {
    const on = i < runs.length && runs[i] >= min;
    if (on && start < 0) start = i;
    if (!on && start >= 0) { out.push({ pos: (start + i - 1) / 2, thick: i - start }); start = -1; }
  }
  return out;
}

/**
 * Ruling lines of a table picture.
 * @param {Uint8Array|Uint8ClampedArray} gray grey levels, w*h
 * @returns {{ h: {pos:number,thick:number}[], v: {pos:number,thick:number}[] }} h = horizontal lines (y), v = vertical lines (x)
 */
export function findGrid(gray, w, h, threshold = 150) {
  const dark = new Uint8Array(w * h);
  for (let i = 0; i < dark.length; i++) dark[i] = gray[i] < threshold ? 1 : 0;
  const minH = Math.max(30, w * 0.4), minV = Math.max(30, h * 0.3);
  return { h: lineGroups(longestRuns(dark, w, h, true), minH), v: lineGroups(longestRuns(dark, w, h, false), minV) };
}

/** Edges between rows (words stacked top to bottom) when the picture has no ruling lines. */
function gapEdgesRows(words) {
  const sorted = [...words].sort((a, b) => a.y - b.y);
  const edges = [];
  let bottom = -Infinity;
  for (const word of sorted) {
    const yc = word.y + word.h / 2;
    if (bottom !== -Infinity && yc > bottom) edges.push((bottom + word.y) / 2);
    bottom = bottom !== -Infinity && yc <= bottom ? Math.max(bottom, word.y + word.h) : word.y + word.h;
  }
  return edges;
}

/** Edges between columns: gaps in the horizontal ink projection wider than about one character. */
function gapEdgesCols(words) {
  const gap = (median(words.map(w => w.h)) || 10) * 1.2;
  const spans = words.map(w => [w.x, w.x + w.w]).sort((a, b) => a[0] - b[0]);
  const edges = [];
  let end = -Infinity;
  for (const [a, b] of spans) {
    if (end !== -Infinity && a - end > gap) edges.push((end + a) / 2);
    end = Math.max(end, b);
  }
  return edges;
}

const cellOf = (edges, value) => edges.reduce((n, e) => n + (e < value ? 1 : 0), 0);
const escapeCell = s => s.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

/**
 * Words with positions -> Markdown table.
 * @param {{x:number,y:number,w:number,h:number,conf:number,text:string}[]} words OCR words (picture coordinates)
 * @param {{h:{pos:number}[], v:{pos:number}[]}|null} grid ruling lines in the same coordinates, if any
 * @returns {{ markdown: string, rows: number, cols: number, conf: number, minConf: number } | null}
 */
export function tableFromWords(words, grid) {
  words = (words || []).filter(w => w.text && /[A-Za-z0-9]/.test(w.text));
  if (words.length < 4) return null;
  const rowEdges = grid && grid.h.length >= 2 ? grid.h.map(l => l.pos) : gapEdgesRows(words);
  const colEdges = grid && grid.v.length >= 2 ? grid.v.map(l => l.pos) : gapEdgesCols(words);
  const cells = new Map();
  for (const word of words) {
    const r = cellOf(rowEdges, word.y + word.h / 2), c = cellOf(colEdges, word.x + word.w / 2);
    const key = r + ':' + c;
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(word);
  }
  const rowIds = [...new Set([...cells.keys()].map(k => Number(k.split(':')[0])))].sort((a, b) => a - b);
  const colIds = [...new Set([...cells.keys()].map(k => Number(k.split(':')[1])))].sort((a, b) => a - b);
  if (rowIds.length < 2 || colIds.length < 2) return null;
  const text = (r, c) => {
    const ws = cells.get(r + ':' + c);
    if (!ws) return '';
    // reading order inside a cell: line by line, then left to right
    const medH = median(ws.map(w => w.h)) || 10;
    ws.sort((a, b) => (Math.abs(a.y - b.y) > medH * 0.6 ? a.y - b.y : a.x - b.x));
    return escapeCell(ws.map(w => w.text).join(' '));
  };
  const lines = rowIds.map(r => '| ' + colIds.map(c => text(r, c)).join(' | ') + ' |');
  lines.splice(1, 0, '| ' + colIds.map(() => '---').join(' | ') + ' |');
  const confs = words.map(w => w.conf);
  return {
    markdown: lines.join('\n'), rows: rowIds.length, cols: colIds.length,
    conf: confs.reduce((a, b) => a + b, 0) / confs.length, minConf: Math.min(...confs)
  };
}

/** Does the picture have a ruled grid (2+ horizontal and 2+ vertical lines)? Quick check on a small copy. */
export async function looksRuled(blob) {
  const { gray, w, h } = await toGray(blob, 900);
  const grid = findGrid(gray, w, h);
  return grid.h.length >= 2 && grid.v.length >= 2;
}

async function toGray(blob, targetWidth) {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.max(0.2, Math.min(3, targetWidth / bitmap.width));
  const w = Math.round(bitmap.width * scale), h = Math.round(bitmap.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close?.();
  const d = ctx.getImageData(0, 0, w, h).data;
  const gray = new Uint8Array(w * h);
  for (let i = 0; i < gray.length; i++) gray[i] = (d[i * 4] * 77 + d[i * 4 + 1] * 150 + d[i * 4 + 2] * 29) >> 8;
  return { gray, w, h, canvas, ctx };
}

/**
 * Read a table picture into Markdown. Resolves null when no usable table comes out (the caller keeps the picture then).
 * @param {Blob} blob
 * @returns {Promise<{ markdown: string, rows: number, cols: number, conf: number, minConf: number, ruled: boolean } | null>}
 */
export async function ocrTable(blob) {
  const PAD = 24;
  const { gray, w, h } = await toGray(blob, 2000);
  const grid = findGrid(gray, w, h);
  const ruled = grid.h.length >= 2 && grid.v.length >= 2;
  // Clean copy: ruling lines erased (they sit between the text), white margin around it, plain black on white.
  const clean = document.createElement('canvas');
  clean.width = w + PAD * 2; clean.height = h + PAD * 2;
  const ctx = clean.getContext('2d');
  const img = ctx.createImageData(clean.width, clean.height);
  const wipe = new Uint8Array(w * h);
  if (ruled) {
    for (const l of grid.h) for (let y = Math.max(0, Math.floor(l.pos - l.thick / 2 - 2)); y <= Math.min(h - 1, Math.ceil(l.pos + l.thick / 2 + 2)); y++) wipe.fill(1, y * w, (y + 1) * w);
    for (const l of grid.v) for (let x = Math.max(0, Math.floor(l.pos - l.thick / 2 - 2)); x <= Math.min(w - 1, Math.ceil(l.pos + l.thick / 2 + 2)); x++) for (let y = 0; y < h; y++) wipe[y * w + x] = 1;
  }
  for (let i = 0; i < img.data.length; i += 4) { img.data[i] = img.data[i + 1] = img.data[i + 2] = 255; img.data[i + 3] = 255; }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = wipe[y * w + x] ? 255 : gray[y * w + x];
      const o = ((y + PAD) * clean.width + x + PAD) * 4;
      img.data[o] = img.data[o + 1] = img.data[o + 2] = v;
    }
  }
  ctx.putImageData(img, 0, 0);
  const png = await new Promise(resolve => clean.toBlob(resolve, 'image/png'));
  const { ocrImage } = await import('./ocr.js');
  const ocr = await ocrImage(png, { psm: 11 });
  const words = ocr.boxes.map(b => ({ ...b, x: b.x - PAD, y: b.y - PAD }));
  const table = tableFromWords(words, ruled ? grid : null);
  return table ? { ...table, ruled } : null;
}

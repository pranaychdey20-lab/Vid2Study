/**
 * Repeated figures: the SAME slide caught several times. A teacher who writes on a slide for minutes produces a new frame for every
 * checkmark; a presenter's head that moves makes another; a crop of the plain slide and the annotated frame are a third. Pixel by pixel
 * (with a one-pixel shift allowed) two frames are compared cell by cell on a 32 x 18 grid:
 *   - a cell is CONTENT when it holds ink (anything unlike the slide background)
 *   - a cell DIFFERS when enough of its pixels differ; a differing cell is ADDED (blank in A, ink in B), REMOVED, or CHANGED (ink in both)
 *   - "same"   : almost nothing added, removed or changed (a moved head, compression noise)
 *   - "b-more" : B = A + ink in places A was blank (handwriting, a new bullet); A adds nothing   ("a-more" the other way round)
 *   - anything else (different text in the same places, a different photo, ink erased AND added) is a different picture.
 * Different slides that share a template differ in the CHANGED cells (other words where words were), so they never match.
 * `frameGrid` needs a browser (createImageBitmap + OffscreenCanvas); everything else is pure.
 */
export const GRID_W = 32, GRID_H = 18, CELL = 10; // the picture is compared at 320 x 180
const PIX_TOL = 40, CELL_DIFF = 0.06, INK_FRAC = 0.03;

/** Grey 320 x 180 copy of a picture -> its grid (see `describeGrid`). */
export async function frameGrid(blob) {
  const bitmap = await createImageBitmap(blob);
  try {
    const w = GRID_W * CELL, h = GRID_H * CELL;
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bitmap, 0, 0, w, h);
    const rgba = ctx.getImageData(0, 0, w, h).data;
    const gray = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) gray[i] = (rgba[i * 4] * 77 + rgba[i * 4 + 1] * 150 + rgba[i * 4 + 2] * 29) >> 8;
    return describeGrid(gray, bitmap.width / bitmap.height);
  } finally { bitmap.close?.(); }
}

/** { gray, ratio, mean (per cell), ink (per cell, 0/1), inkCount } of a 320 x 180 grey picture. Pure. */
export function describeGrid(gray, ratio = 16 / 9) {
  const W = GRID_W * CELL;
  const buckets = new Array(16).fill(0), sums = new Array(16).fill(0);
  for (const g of gray) { buckets[g >> 4]++; sums[g >> 4] += g; }
  const top = buckets.indexOf(Math.max(...buckets));
  const bg = sums[top] / buckets[top];
  const mean = new Float32Array(GRID_W * GRID_H), ink = new Uint8Array(GRID_W * GRID_H);
  let inkCount = 0;
  for (let cy = 0; cy < GRID_H; cy++) for (let cx = 0; cx < GRID_W; cx++) {
    let sum = 0, far = 0;
    for (let y = cy * CELL; y < cy * CELL + CELL; y++) for (let x = cx * CELL; x < cx * CELL + CELL; x++) {
      const g = gray[y * W + x];
      sum += g;
      if (Math.abs(g - bg) > PIX_TOL) far++;
    }
    const c = cy * GRID_W + cx;
    mean[c] = sum / (CELL * CELL);
    if (far >= CELL * CELL * INK_FRAC) { ink[c] = 1; inkCount++; }
  }
  return { gray, ratio, mean, ink, inkCount };
}

/** Per cell: does it differ between a and b? A pixel differs when no pixel of the other picture within one step comes close. */
function differingCells(a, b) {
  const W = GRID_W * CELL, H = GRID_H * CELL;
  const near = (src, other, x, y) => {
    const v = src[y * W + x];
    for (let dy = -1; dy <= 1; dy++) {
      const yy = y + dy;
      if (yy < 0 || yy >= H) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx;
        if (xx >= 0 && xx < W && Math.abs(other[yy * W + xx] - v) <= PIX_TOL) return true;
      }
    }
    return false;
  };
  const out = new Uint8Array(GRID_W * GRID_H);
  for (let cy = 0; cy < GRID_H; cy++) for (let cx = 0; cx < GRID_W; cx++) {
    let n = 0;
    for (let y = cy * CELL; y < cy * CELL + CELL; y++) for (let x = cx * CELL; x < cx * CELL + CELL; x++) {
      if (!near(a.gray, b.gray, x, y) || !near(b.gray, a.gray, x, y)) n++;
    }
    out[cy * GRID_W + cx] = n >= CELL * CELL * CELL_DIFF ? 1 : 0;
  }
  return out;
}

/**
 * How picture b relates to picture a: 'same' | 'b-more' | 'a-more' | null (different pictures). Also the cells b adds (for the crop rule).
 * @returns {{ relation: string|null, added?: Uint8Array, removed?: Uint8Array }}
 */
export function compareGrids(a, b) {
  if (!a || !b || Math.abs(a.ratio - b.ratio) > 0.03 * Math.max(a.ratio, b.ratio)) return { relation: null };
  const cells = GRID_W * GRID_H;
  let union = 0, rough = 0;
  for (let c = 0; c < cells; c++) {
    if (!a.ink[c] && !b.ink[c]) continue;
    union++;
    if (a.ink[c] && b.ink[c] && Math.abs(a.mean[c] - b.mean[c]) > 45) rough++; // quick test: clearly other content in the same place
  }
  if (union < 20 || rough > union * 0.25) return { relation: null };
  const diff = differingCells(a, b);
  const added = new Uint8Array(cells), removed = new Uint8Array(cells);
  let nAdded = 0, nRemoved = 0, nChanged = 0;
  for (let c = 0; c < cells; c++) {
    if (!diff[c] || (!a.ink[c] && !b.ink[c])) continue;
    if (!a.ink[c]) { added[c] = 1; nAdded++; } else if (!b.ink[c]) { removed[c] = 1; nRemoved++; } else nChanged++;
  }
  const small = n => n <= union * 0.04;
  if (nChanged > union * 0.1) return { relation: null };
  if (small(nAdded) && small(nRemoved)) return { relation: 'same', added, removed };
  if (small(nRemoved)) return { relation: 'b-more', added, removed };
  if (small(nAdded)) return { relation: 'a-more', added: removed, removed: added };
  return { relation: null };
}

/**
 * Group repeated pictures. `items` = [{ id, grid, crop? , t? }] (grid from frameGrid / describeGrid). Each group keeps ONE picture:
 * the one with the most ink (the most information: every annotation), the later one on a tie. `uncrop` = the kept picture has ink
 * outside its crop box that the plainest copy does not have (handwriting beside the picture): show it whole.
 * @returns {{ keep: any, members: any[], uncrop: boolean }[]} only groups with at least two members
 */
export function groupRepeats(items) {
  const list = items.filter(it => it?.grid);
  const parent = list.map((_, i) => i);
  const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    if (find(i) === find(j)) continue;
    if (compareGrids(list[i].grid, list[j].grid).relation) parent[find(j)] = find(i);
  }
  const groups = new Map();
  list.forEach((it, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(it); });
  const out = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const richest = members.reduce((best, it) => {
      const d = it.grid.inkCount - best.grid.inkCount;
      return d > best.grid.inkCount * 0.02 || (Math.abs(d) <= best.grid.inkCount * 0.02 && (it.t ?? 0) > (best.t ?? 0)) ? it : best;
    });
    const plainest = members.reduce((best, it) => (it.grid.inkCount < best.grid.inkCount ? it : best));
    let uncrop = false;
    if (richest.crop && plainest !== richest) {
      const { added } = compareGrids(plainest.grid, richest.grid);
      const box = richest.crop;
      let outside = 0;
      for (let c = 0; added && c < added.length; c++) {
        if (!added[c]) continue;
        const x = ((c % GRID_W) + 0.5) / GRID_W, y = (Math.floor(c / GRID_W) + 0.5) / GRID_H;
        if (x < box.x || x > box.x + box.w || y < box.y || y > box.y + box.h) outside++;
      }
      uncrop = outside >= 3;
    }
    out.push({ keep: richest, members, uncrop });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The saved notes: ![Figure 3: title](images/x.png) + *FIG 3 · mm:ss — caption* (+ a blank line and "[Watch at ...](...)")
// ---------------------------------------------------------------------------------------------------------------------------------
const FIG_LINE = /^!\[Figure \d+:[^\n]*\]\(images\/([^)\s]+)\)$/;

/** Figure blocks of the saved Markdown in reading order: { file, start, end (exclusive line), section }. Pure. */
function figureBlocks(lines) {
  const out = [];
  let section = 0, fence = '';
  for (let i = 0; i < lines.length; i++) {
    const marker = /^\s*(```|~~~)/.exec(lines[i])?.[1];
    if (marker && (!fence || marker === fence)) { fence = fence ? '' : marker; continue; }
    if (fence) continue;
    if (/^#{1,3}\s/.test(lines[i])) { section++; continue; }
    const m = FIG_LINE.exec(lines[i]);
    if (!m) continue;
    let end = i + 1;
    if (/^\*FIG \d+ ·/.test(lines[end] || '')) end++;
    if (!(lines[end] || '').trim() && /^\[Watch at [^\]]*\]\([^)]*\)\s*$/.test(lines[end + 1] || '')) end += 2;
    out.push({ file: m[1], start: i, end, section });
    i = end - 1;
  }
  return out;
}

/** Drop the writer's frame ids from a caption ("(duplicate of F113)", "Identical view to F30 with ..."). Pure. */
export function cleanCaption(text) {
  return String(text || '')
    .replace(/\s*\((?:a |an )?(?:duplicate|copy|repeat) of F\d+\)/gi, '')
    .replace(/\b(?:identical (?:view )?to|same (?:view )?as|duplicate of|repeat of) F\d+(?: (?:with|but|and) )?/gi, m => (/ (with|but|and) $/i.test(m) ? 'The same slide, ' : 'The same slide'))
    .replace(/\s*\bF\d+\b(?=[),.;])/g, '')
    .replace(/\s{2,}/g, ' ');
}

/**
 * Rewrite a saved lecture so each group shows ONE figure: the kept picture takes the place of the group's first appearance; a later
 * appearance in the same topic disappears, one in another topic becomes "*Same picture as [Figure](#fig:file) above.*" (the page turns
 * that into a numbered link). Figures are renumbered in reading order, result.frames follows. Pure.
 * @param {object} result  saved lecture { summary_markdown, summary_raw, frames }
 * @param {{ keep: string, members: string[], uncrop?: boolean }[]} groups  by filename
 * @returns {{ result: object, removed: number }}
 */
export function applyFigureGroups(result, groups) {
  const lines = String(result.summary_markdown || '').split('\n');
  const blocks = figureBlocks(lines);
  const groupOf = new Map();
  for (const g of groups) for (const m of g.members) groupOf.set(m, g);
  const blockOf = new Map(blocks.map(b => [b.file, b]));
  const replace = new Map(); // start line -> new lines (or [] to remove)
  const firstAt = new Map(); // group -> its first block
  let removed = 0;
  for (const b of blocks) {
    const g = groupOf.get(b.file);
    if (!g || !blockOf.has(g.keep)) continue;
    const first = firstAt.get(g);
    if (!first) {
      firstAt.set(g, b);
      if (b.file !== g.keep) { const k = blockOf.get(g.keep); replace.set(b.start, { end: b.end, lines: lines.slice(k.start, k.end) }); }
      continue;
    }
    removed++;
    replace.set(b.start, { end: b.end, lines: b.section === first.section ? [] : [`*Same picture as [Figure](#fig:${g.keep}) above.*`] });
  }
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const r = replace.get(i);
    if (r) { out.push(...r.lines); i = r.end - 1; continue; }
    out.push(lines[i]);
  }
  // several references in a row (a recap that shows earlier slides again) become ONE line
  const REF = /^\*Same picture as \[Figure\]\(#fig:([^)\s]+)\) above\.\*$/;
  for (let i = 0; i < out.length; i++) {
    if (!REF.test(out[i])) continue;
    const files = [REF.exec(out[i])[1]];
    let j = i + 1;
    for (;;) {
      let k = j;
      while (k < out.length && !out[k].trim()) k++;
      if (k < out.length && REF.test(out[k])) { files.push(REF.exec(out[k])[1]); j = k + 1; } else break;
    }
    const unique = [...new Set(files)];
    if (files.length > 1) out.splice(i, j - i, unique.length > 1 ? `*Shown earlier: ${unique.map(f => `[Figure](#fig:${f})`).join(', ')}.*` : out[i]);
  }
  // renumber in reading order; captions lose the writer's frame ids
  let n = 0;
  const number = new Map();
  const md = out.map((line, i) => {
    const m = FIG_LINE.exec(line);
    if (m) { if (!number.has(m[1])) number.set(m[1], ++n); return line.replace(/^!\[Figure \d+:/, `![Figure ${number.get(m[1])}:`); }
    const prev = FIG_LINE.exec(out[i - 1] || '');
    if (prev && /^\*FIG \d+ ·/.test(line)) return cleanCaption(line.replace(/^\*FIG \d+ ·/, `*FIG ${number.get(prev[1])} ·`));
    return line;
  }).join('\n').replace(/\n{3,}/g, '\n\n');
  // the raw notes (for the AI): [[FRAME:index]] markers follow the same choice
  const indexOf = new Map((result.frames || []).filter(f => f.filename).map(f => [f.filename, Number(f.index)]));
  const fileOf = new Map([...indexOf].map(([file, index]) => [index, file]));
  const seenRaw = new Set();
  const raw = String(result.summary_raw || '').replace(/\[\[FRAME:(\d+)\]\]/g, (marker, id) => {
    const g = groupOf.get(fileOf.get(Number(id)));
    if (!g) return marker;
    if (seenRaw.has(g)) return '';
    seenRaw.add(g);
    return indexOf.has(g.keep) ? `[[FRAME:${indexOf.get(g.keep)}]]` : marker;
  }).replace(/\n{3,}/g, '\n\n');
  const uncrop = new Set(groups.filter(g => g.uncrop).map(g => g.keep));
  const frames = (result.frames || []).filter(f => !f.filename || number.has(f.filename) || !groupOf.has(f.filename))
    .map(f => {
      const next = { ...f, ...(number.has(f.filename) ? { figure: number.get(f.filename) } : {}) };
      if (next.description) next.description = cleanCaption(next.description);
      if (uncrop.has(f.filename)) delete next.crop;
      return next;
    })
    .sort((a, b) => (a.figure ?? 1e9) - (b.figure ?? 1e9));
  return { result: { ...result, summary_markdown: md, summary_raw: raw, frames }, removed };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// A figure in the wrong topic (a photo of legged robots inside the surgery topic): its caption is compared with every topic of the
// same video; it moves only when another topic CLEARLY talks about what the caption names, to right after that topic's best paragraph.
// ---------------------------------------------------------------------------------------------------------------------------------
const GENERIC = new Set('figure slide slides shows shown showing show diagram image images photo photos photograph photographs picture illustration illustrated illustrating schematic view labelled labeled annotated annotation annotations handwritten blue checkmark checkmarks with from that this into their there which where along each other using used left right top bottom side example examples lecture video frame screen text title'.split(' '));
const stem = w => w.replace(/(?:ies)$/, 'y').replace(/(?:ing|ed|es|s)$/, '');
const keyWords = text => new Set(String(text || '').toLowerCase().replace(/\$[^$]*\$/g, ' ').split(/[^a-z0-9]+/).filter(w => w.length >= 4 && !GENERIC.has(w)).map(stem));

/** Split saved Markdown into units (heading, figure, other block), each with its topic and its video group. */
function units(md) {
  const lines = String(md || '').split('\n');
  const out = [];
  let topic = -1, group = 0, i = 0;
  while (i < lines.length) {
    if (!lines[i].trim()) { i++; continue; }
    const start = i;
    const head = /^(#{2,4})\s+(.*)$/.exec(lines[i]);
    if (head) {
      if (head[1] === '##' || /^Video:/i.test(head[2])) group++;
      topic = head[1] === '###' ? start : head[1] === '##' ? -1 : topic;
      out.push({ kind: 'head', start, end: i + 1, topic: head[1] === '###' ? start : -1, group });
      i++; continue;
    }
    if (FIG_LINE.test(lines[i])) {
      let end = i + 1;
      if (/^\*FIG \d+ ·/.test(lines[end] || '')) end++;
      if (!(lines[end] || '').trim() && /^\[Watch at [^\]]*\]\([^)]*\)\s*$/.test(lines[end + 1] || '')) end += 2;
      out.push({ kind: 'fig', start, end, topic, group, caption: /^\*FIG \d+ · web /.test(lines[start + 1] || '') ? '' : (lines[start + 1] || '').replace(/^\*FIG \d+ · [\d:]+ — /, '') });
      i = end; continue;
    }
    const fence = /^\s*(```|~~~)/.exec(lines[i])?.[1];
    if (fence) { i++; while (i < lines.length && !lines[i].trim().startsWith(fence)) i++; i = Math.min(lines.length, i + 1); }
    else { i++; while (i < lines.length && lines[i].trim() && !/^#{1,6}\s/.test(lines[i]) && !FIG_LINE.test(lines[i])) i++; } // always moves on
    out.push({ kind: 'text', start, end: i, topic, group, words: keyWords(lines.slice(start, i).join(' ')) });
  }
  return { lines, list: out };
}

/**
 * Move figures that sit in the wrong topic. Returns { md, moved: [{ caption, to }] }. Conservative: the caption needs 3+ telling words,
 * the new topic must match at least 3 of them and at least 3 more than the current one. Pure.
 */
export function relocateFigures(md) {
  const { lines, list } = units(md);
  const topics = new Map(); // topic start line -> { group, heading }
  for (const u of list) if (u.kind === 'head' && u.topic >= 0) topics.set(u.topic, { group: u.group, heading: lines[u.start].replace(/^###\s+/, ''), words: keyWords(lines[u.start]) });
  // paragraphs are compared, not whole topics (a long topic contains every word), and a word counts by how rare it is in the notes
  const paras = list.filter(x => x.kind === 'text' && topics.has(x.topic));
  const df = new Map();
  for (const p of [...paras, ...topics.values()]) for (const w of p.words) df.set(w, (df.get(w) || 0) + 1);
  const idf = w => Math.log((paras.length + 1) / ((df.get(w) || 0) + 1));
  const score = (kw, p) => { let n = 0, sum = 0; for (const w of kw) if (p.words.has(w)) { n++; sum += idf(w); } return { n, sum }; };
  const moves = new Map(); // figure unit -> destination text unit
  const moved = [];
  for (const u of list) {
    if (u.kind !== 'fig' || !topics.has(u.topic)) continue;
    const kw = keyWords(u.caption);
    if (kw.size < 3) continue;
    let here = 0, best = null, bestScore = { n: 0, sum: 0 };
    for (const p of paras) {
      if (topics.get(p.topic).group !== u.group) continue;
      const sc = score(kw, p), title = score(kw, topics.get(p.topic)); // a topic named after the picture counts too
      sc.n += title.n; sc.sum += title.sum;
      if (p.topic === u.topic) here = Math.max(here, sc.sum);
      else if (sc.sum > bestScore.sum) { best = p; bestScore = sc; }
    }
    // only a clear case: 3+ shared words, twice the evidence of the current topic and a real margin
    if (!best || bestScore.n < 3 || bestScore.sum < 2 * here || bestScore.sum - here < 5) continue;
    moves.set(u, best);
    moved.push({ caption: u.caption, to: topics.get(best.topic).heading });
  }
  if (!moves.size) return { md: String(md || ''), moved };
  const after = new Map();
  for (const [fig, target] of moves) { if (!after.has(target)) after.set(target, []); after.get(target).push(fig); }
  const out = [];
  let last = 0;
  for (const u of list) {
    if (moves.has(u)) { out.push(...lines.slice(last, u.start)); last = u.end; continue; }
    if (after.has(u)) {
      out.push(...lines.slice(last, u.end));
      for (const fig of after.get(u)) out.push('', ...lines.slice(fig.start, fig.end));
      out.push('');
      last = u.end;
    }
  }
  out.push(...lines.slice(last));
  return { md: out.join('\n').replace(/\n{3,}/g, '\n\n'), moved };
}

/**
 * The writer's bookkeeping lines (<!--REDUNDANT F6,F10-->, RENDERED, FIGS, NEEDS, LECTURE) must never reach the reader, and a heading
 * left with nothing under it (a "sources" section that only held such a line) goes too. Code blocks are left alone. Pure.
 */
export function cleanWriterMarkers(md) {
  const text = String(md || '');
  if (!/<!--\s*(?:REDUNDANT|RENDERED|FIGS|NEEDS|LECTURE)\b/i.test(text)) return text;
  const lines = text.split('\n');
  let fence = '';
  const kept = [];
  for (const line of lines) {
    const marker = /^\s*(```|~~~)/.exec(line)?.[1];
    if (marker && (!fence || marker === fence)) { fence = fence ? '' : marker; kept.push(line); continue; }
    if (fence) { kept.push(line); continue; }
    if (/^\s*(?:<!--\s*(?:REDUNDANT|RENDERED|FIGS|NEEDS|LECTURE|COVERAGE|MISSING)\b[\s\S]*?-->\s*)+$/i.test(line)) continue; // one or several markers, nothing else
    kept.push(line.replace(/<!--\s*(?:REDUNDANT|RENDERED|FIGS|NEEDS|LECTURE|COVERAGE|MISSING)\b[\s\S]*?-->/gi, ''));
  }
  // drop headings (## to ####) whose section is now empty: the next non-blank line is a heading of the same or a higher level, or the end
  const level = line => /^(#{2,3})\s/.exec(line)?.[1].length || 0; // "#### Video:" labels are never dropped
  const out = [];
  for (let i = kept.length - 1; i >= 0; i--) {
    const lv = level(kept[i]);
    if (lv) {
      const next = out.find(l => /[\p{L}\p{N}]/u.test(l)); // the next line with a real word (leftover symbols or invisible characters do not count)
      if (next === undefined || (level(next) && level(next) <= lv)) continue;
    }
    out.unshift(kept[i]);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

/**
 * Older notes carry app messages the reader cannot act on: "Watch Out: Verify the formal wording against the slide." (the app could
 * not match a slide quotation to the OCR text; the reader has no slide to check) and "The slide at 03:12 was read as: ...". The slide
 * text that follows is kept as an "On the slide" box, a lone message goes, and slide bullet glyphs (□ ■ ▪ ❑ ...) become list bullets.
 * Code blocks are left alone. Pure.
 */
export function cleanSlideCallouts(md) {
  const lines = String(md || '').split('\n');
  const out = [];
  let fence = '';
  const VERIFY = /^\s*>\s*\*\*Watch Out:\*\*\s*Verify the formal wording against (?:the slide(?: at [\d:]+)?|frame F\d+)\.?\s*$/i;
  const UNVERIFIED = /^\s*>\s*\*\*Watch Out:\*\*\s*The cited slide could not be verified for this video\.?\s*$/i;
  const READ_AS = /^(\s*>\s*)\*\*Watch Out:\*\*\s*(?:The slide at ([\d:]+)|Frame F\d+) was read as:\s*(.*?)\s*Check the original slide for exact wording\.?\s*$/i;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const marker = /^\s*(```|~~~)/.exec(line)?.[1];
    if (marker && (!fence || marker === fence)) fence = fence ? '' : marker;
    if (fence) { out.push(line); continue; }
    if (VERIFY.test(line) || UNVERIFIED.test(line)) {
      let j = i + 1;
      while (j < lines.length && /^\s*>/.test(lines[j]) && !/^\s*>\s*$/.test(lines[j]) && !/^\s*>\s*\*\*[A-Z][\w ]*:\*\*/.test(lines[j])) j++;
      if (j > i + 1) out.push('> **On the slide:**'); // the slide text that follows stays, under a label that says what it is
      continue;
    }
    const read = READ_AS.exec(line);
    if (read) { out.push(`${read[1]}**Quote:** ${read[3]} *(Read from the slide${read[2] ? ` at ${read[2]}` : ''} by the app's text recognition, which can miss or change a letter: the meaning is the slide's, check a letter-exact quotation against the slide text in the Processing log.)*`); continue; }
    out.push(line.replace(/^(\s*(?:>\s*)?)[□■▪▫◻◼❑❒❏◆◇➢➤►▶]\s+/, '$1- '));
  }
  return out.join('\n');
}

/**
 * Frames the writer names in its text ("F107 shows ...") but did not place as figures get a [[FRAME:n]] marker right after the
 * paragraph that names them, so the reader sees what is meant (`resolveFrameRefs` then turns the name into a link). `exists(n)`
 * says whether frame n has a picture. Code blocks and maths are ignored; F1-F9 alone are not taken (an "F1 score"). Pure.
 */
export function showMentionedFrames(md, exists = () => true) {
  const text = String(md || '');
  const placed = new Set([...text.matchAll(/\[\[FRAME:(\d+)\]\]/g)].map(m => Number(m[1])));
  const lines = text.split('\n');
  const out = [];
  let fence = '', pending = [];
  const flush = () => { for (const n of pending) out.push('', `[[FRAME:${n}]]`, ''); pending = []; };
  for (const line of lines) {
    const marker = /^\s*(```|~~~)/.exec(line)?.[1];
    if (marker && (!fence || marker === fence)) fence = fence ? '' : marker;
    if (!fence && !line.trim()) flush();
    out.push(line);
    if (fence || /^\s*#|^!\[|^\*FIG /.test(line)) continue;
    const prose = line.replace(/`[^`]*`|\$\$[^$]*\$\$|\$[^$\n]*\$|\[\[FRAME:\d+\]\]|<!--[\s\S]*?-->/g, ' ');
    for (const m of prose.matchAll(/\b(?:(?:frames?|slides?|figures?|slide (?:definition|quote))\s+F(\d+)|F(\d{2,4}))\b/gi)) {
      const n = Number(m[1] || m[2]);
      if (!placed.has(n) && exists(n)) { placed.add(n); pending.push(n); }
    }
  }
  flush();
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

/**
 * A slide passage the OCR text does not confirm word for word. It says why, shows what was read, and names the frame ("frame F12"),
 * which the figure steps turn into the slide's picture or a link to it, so the reader can compare. Pure.
 */
export function unconfirmedQuote(label, passage, time, frame, ocr) {
  let read = String(ocr || '').replace(/\s+/g, ' ').replace(/[“”"]/g, "'").trim();
  if (read.length > 280) read = read.slice(0, 280).replace(/\s+\S*$/, '') + '…';
  return `> **${label}${time ? ` (${time})` : ''}:** ${passage}\n> *The wording above could not be confirmed letter for letter: the app reads slides with text recognition (OCR), which can miss or change characters. ` +
    `${read ? `Its raw reading of that slide: “${read}”.` : 'It could read no text from that slide (handwriting, or words inside a picture).'}${frame ? ` Compare with frame F${frame}.` : ''}*`;
}

/** Version of the check saved lectures carry (result.figureCheck): older ones are checked again when opened. */
export const FIGURE_CHECK = 3;

/** Log lines for figures that moved to the topic their caption is about. */
export const movedLog = moved => (moved?.length ? ['## Figures moved to the topic they belong to',
  ...moved.map(m => `“${m.caption.replace(/\*+$/, '').slice(0, 140)}” moved to “${m.to}”, the topic whose text matches its caption.`)] : []);

/**
 * The writer sometimes names frames by their internal id ("in F107", "F112 contrasts ...", "(F12, F14)"), which means nothing to a
 * reader. Each id becomes a link to its figure when the notes show it (`[Figure](#fig:file)`, numbered when drawn), else plain words
 * ("the slide at 03:12" / "the slide"). Code, inline code and maths are left alone; F1-F9 alone (an "F1 score") are only changed after
 * "frame" or inside brackets. `lookup(n)` -> { file } | { time } | null. Pure.
 */
export function resolveFrameRefs(md, lookup = () => null) {
  const words = (n, cap) => {
    const hit = lookup(Number(n));
    if (hit?.file) return `[Figure](#fig:${hit.file})`;
    const s = hit?.time ? `the slide at ${hit.time}` : 'the slide';
    return cap ? s[0].toUpperCase() + s.slice(1) : s;
  };
  const sentenceStart = before => !before.trim() || /(?:[.!?:]|\*\*|^[-*+>]|^\d+[.)]|\|)\s*$/.test(before.trim());
  const fixText = text => text
    // "(F12)", "(F12, F14)", "(see F12 and F14)": a figure link list, or nothing when no figure is shown
    .replace(/\s?\((?:see |cf\. )?F\d+(?:\s*(?:,|;|and|&|\/)\s*F\d+)*\)/g, m => {
      const links = [...m.matchAll(/F(\d+)/g)].map(x => lookup(Number(x[1]))).filter(h => h?.file).map(h => `[Figure](#fig:${h.file})`);
      return links.length ? ` (see ${[...new Set(links)].join(', ')})` : '';
    })
    .replace(/\b(?:the |this |that )?(?:frames?|slides?|figures?|images?)\s+F(\d+)\b/gi, (m, n, at, s) => words(n, sentenceStart(s.slice(0, at))))
    .replace(/\bF(\d{2,4})\b/g, (m, n, at, s) => words(n, sentenceStart(s.slice(0, at))));
  let fence = '';
  return String(md || '').split('\n').map(line => {
    const marker = /^\s*(```|~~~)/.exec(line)?.[1];
    if (marker && (!fence || marker === fence)) { fence = fence ? '' : marker; return line; }
    if (fence || /^!\[|^\*FIG \d+ ·|^\*\*FIG /.test(line) || !/F\d/.test(line)) return line;
    // leave inline code and maths as they are
    return line.split(/(`[^`]*`|\$\$[^$]*\$\$|\$[^$\n]*\$|\[\[FRAME:\d+\]\]|<!--[^>]*-->)/).map((part, i) => (i % 2 ? part : fixText(part))).join('');
  }).join('\n');
}

/** "[Figure](#fig:x.png)" -> "[Figure 7](#fig-7)", from the figure lines of the same Markdown. Used when the notes are drawn. Pure. */
export function resolveFigureLinks(md) {
  const text = String(md || '');
  if (!text.includes('](#fig:')) return text;
  const number = new Map();
  for (const m of text.matchAll(/^!\[Figure (\d+):[^\n]*\]\(images\/([^)\s]+)\)$/gm)) if (!number.has(m[2])) number.set(m[2], m[1]);
  return text.replace(/\[([^\]]*)\]\(#fig:([^)\s]+)\)/g, (all, label, file) => {
    const n = number.get(file);
    return n ? `[Figure ${n}](#fig-${n})` : label.replace(/^Figure$/, 'the figure');
  });
}

/**
 * Check a saved lecture's figures for repeats and rewrite it. `load(filename)` returns the picture Blob (or null).
 * @returns {Promise<{ result: object, removed: number, groups: { keep: string, members: string[], uncrop: boolean }[] }>}
 */
export async function dedupeSavedFigures(result, load) {
  const items = [];
  for (const f of result.frames || []) {
    if (!f.filename) continue;
    const blob = await load(f.filename).catch(() => null);
    const grid = blob && await frameGrid(blob).catch(() => null);
    if (grid) items.push({ id: f.filename, grid, crop: f.crop, t: f.timestamp_seconds });
  }
  const groups = groupRepeats(items).map(g => ({ keep: g.keep.id, members: g.members.map(m => m.id), uncrop: g.uncrop }));
  // figures in the wrong topic move first; then repeats collapse and every figure is renumbered in reading order
  const placed = relocateFigures(result.summary_markdown);
  const done = applyFigureGroups({ ...result, summary_markdown: placed.md }, groups);
  return { ...done, groups, moved: placed.moved };
}

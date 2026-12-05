/**
 * Figures as the assistant sees and edits them. A lecture keeps its notes twice: the saved Markdown (summary_markdown: a figure is
 * "![Figure 7: ...](images/x.png)" + "*FIG 7 · mm:ss — caption*") and the raw notes (summary_raw: "[[FRAME:12]]"). The model only ever
 * sees "[[FIGURE:7]]", the number the reader sees, and every change it makes is applied to BOTH copies and to result.frames.
 * Pure: no DOM, no storage.
 */
import { parseSections, applyOps, renumberFigures, FIGURE_REF } from './notes-edit.js';

const FIG_LINE = /^!\[Figure (\d+):[^\n]*\]\(images\/([^)\s]+)\)\s*$/;
const split = (md) => String(md || '').replace(/\r\n?/g, '\n').split('\n');
const tidy = (lines) => lines.join('\n').replace(/\n{3,}/g, '\n\n');

/** The lines of the figure block that starts at line i of the saved Markdown: picture, caption, optional "Watch at" link. */
function blockEnd(lines, i) {
  let end = i + 1;
  if (/^\*FIG \d+ ·/.test(lines[end] || '')) end++;
  if (!(lines[end] || '').trim() && /^\[Watch at [^\]]*\]\([^)]*\)\s*$/.test(lines[end + 1] || '')) end += 2;
  return end;
}

/** Which section (by heading) holds line i. */
function headingAt(sections, i) {
  return sections.find(s => i > s.start && i < s.end)?.heading || null;
}

/**
 * Figures of the saved notes in reading order.
 * @returns {{ n, file, index, heading, section, time, caption, cropped, block }[]}
 */
export function figureList(result) {
  const lines = split(result.summary_markdown);
  const { sections } = parseSections(lines.join('\n'));
  const frames = new Map((result.frames || []).filter(f => f.filename).map(f => [f.filename, f]));
  const out = [], seen = new Set();
  for (let i = 0; i < lines.length; i++) {
    const m = FIG_LINE.exec(lines[i]);
    if (!m || seen.has(m[2])) continue;
    seen.add(m[2]);
    const end = blockEnd(lines, i), frame = frames.get(m[2]);
    const cap = /^\*FIG \d+ · ([\d:]+|web) — (.*)\*\s*$/.exec(lines[i + 1] || '');
    const heading = headingAt(sections, i);
    out.push({
      n: Number(m[1]), file: m[2], index: frame?.index ?? null, heading, section: sections.find(s => s.heading === heading)?.n || 0,
      time: cap?.[1] || frame?.time || '', caption: cap?.[2] || frame?.description || '', cropped: !!frame?.crop, block: lines.slice(i, end).join('\n')
    });
  }
  return out;
}

/** The raw notes as the model sees them: [[FRAME:12]] becomes [[FIGURE:7]] (the number in the notes). Unknown frames are left out. */
export function modelView(result, figures = figureList(result)) {
  const byIndex = new Map(figures.filter(f => f.index != null).map(f => [Number(f.index), f.n]));
  const raw = result.summary_raw || result.summary_markdown || '';
  if (!result.summary_raw) { // only the saved Markdown: its picture blocks become placeholders
    const lines = split(raw), out = [];
    for (let i = 0; i < lines.length; i++) {
      const m = FIG_LINE.exec(lines[i]);
      if (m) { out.push(`[[FIGURE:${m[1]}]]`); i = blockEnd(lines, i) - 1; } else out.push(lines[i]);
    }
    return out.join('\n');
  }
  return String(raw).replace(/\[\[FRAME:(\d+)\]\]/g, (_, id) => (byIndex.has(Number(id)) ? `[[FIGURE:${byIndex.get(Number(id))}]]` : ''));
}

/** Remove every appearance of figure f from one copy, except inside the section `keepIn` (a heading). */
export function dropFigure(doc, f, rich, keepIn = null) {
  let lines = split(doc);
  const { sections } = parseSections(lines.join('\n'));
  const cut = [];
  for (let i = 0; i < lines.length; i++) {
    const hit = rich ? FIG_LINE.exec(lines[i])?.[2] === f.file : f.index != null && lines[i].trim() === `[[FRAME:${f.index}]]`;
    if (!hit || (keepIn && headingAt(sections, i) === keepIn)) continue;
    const end = rich ? blockEnd(lines, i) : i + 1;
    cut.push([i, end]);
    i = end - 1;
  }
  for (const [a, b] of cut.reverse()) lines = [...lines.slice(0, a), ...lines.slice(b)];
  return tidy(lines);
}

/** Replace the first appearance of figure f in the saved Markdown with `text` (the rest are removed). */
export function swapFigure(doc, f, text) {
  const lines = split(doc);
  const i = lines.findIndex(l => FIG_LINE.exec(l)?.[2] === f.file);
  if (i < 0) return doc;
  const next = [...lines.slice(0, i), ...text.split('\n'), ...lines.slice(blockEnd(lines, i))];
  return dropFigure(tidy(next), f, true);
}

/** Add external pictures together at one paragraph, keeping their order in both copies of the notes. */
export function addWebFigures(result, pictures, { heading, anchor = '' }) {
  const framesBefore = result.frames || [];
  const firstIndex = Math.max(0, ...framesBefore.map(f => Number(f.index) || 0)) + 1;
  const clean = s => String(s || '').replace(/[*[\]\n]/g, ' ').replace(/\s+/g, ' ').trim();
  const blocks = [];
  const added = pictures.map(({ file, caption = '', title = '', source = '', sourceName = '' }, i) => {
    const text = clean(caption || title || 'Picture').replace(/\.+$/, '');
    const label = clean(title || text).slice(0, 80);
    const link = /^https:\/\//.test(source) ? source.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\*/g, '%2A').replace(/\s/g, '%20') : '';
    const from = link ? `from the web, not the lecture: [${clean(sourceName) || 'source'}](${link})` : 'added by you, not from the lecture';
    blocks.push(`![Figure 0: ${label}](images/${file})\n*FIG 0 · web — ${text} (${from}).*`);
    return { index: firstIndex + i, filename: file, type: 'web', title: label, description: text, time: '', timestamp_seconds: 0, ...(link ? { source: link } : {}) };
  });
  const op = content => [{ op: 'insert', heading, arg: anchor, content }];
  const placed = applyOps(result.summary_markdown, op(blocks.join('\n\n')));
  const rich = renumberFigures(placed.markdown);
  const raw = result.summary_raw ? applyOps(result.summary_raw, op(added.map(f => `[[FRAME:${f.index}]]`).join('\n\n'))).markdown : result.summary_raw;
  const order = new Map();
  for (const line of split(rich)) { const m = FIG_LINE.exec(line); if (m && !order.has(m[2])) order.set(m[2], Number(m[1])); }
  if (added.some(f => !order.has(f.filename))) throw new Error('The chosen section is no longer in the notes.');
  const frames = [...framesBefore, ...added].map(x => (x.filename && order.has(x.filename) ? { ...x, figure: order.get(x.filename) } : x))
    .sort((a, b) => (a.figure ?? 1e9) - (b.figure ?? 1e9));
  return { summary_raw: raw, summary_markdown: rich, frames, notes: placed.notes };
}

export function addWebFigure(result, { heading, anchor, ...picture }) {
  return addWebFigures(result, [picture], { heading, anchor });
}

/**
 * Apply checked ops (text ops from notes-edit + figure ops) to a saved lecture.
 * @returns {{ summary_raw, summary_markdown, frames, notes: string[] }}
 */
export function applyEdits(result, ops) {
  const figures = figureList(result);
  const byN = new Map(figures.map(f => [f.n, f]));
  let raw = result.summary_raw || '', rich = result.summary_markdown || '';
  let frames = (result.frames || []).map(f => ({ ...f }));
  const notes = [];
  const hasRaw = !!result.summary_raw;

  // ---- text ops: [[FIGURE:n]] becomes the figure itself in each copy; a rewrite keeps every figure of its section ----
  const textOps = ops.filter(op => op.op !== 'figure');
  const placed = []; // [figure, heading]
  const expand = (content, rich_) => String(content).replace(FIGURE_REF, (_, n) => {
    const f = byN.get(Number(n));
    if (!f) return '';
    return rich_ ? f.block : f.index != null ? `[[FRAME:${f.index}]]` : '';
  });
  const richOps = [], rawOps = [];
  for (const op of textOps) {
    let content = op.content;
    if (op.op === 'rewrite') {
      const mine = figures.filter(f => f.heading === op.heading);
      const named = new Set([...String(content).matchAll(FIGURE_REF)].map(m => Number(m[1])));
      const missing = mine.filter(f => !named.has(f.n));
      if (missing.length) content = `${String(content).trim()}\n\n${missing.map(f => `[[FIGURE:${f.n}]]`).join('\n\n')}`;
    }
    for (const m of String(content).matchAll(FIGURE_REF)) { const f = byN.get(Number(m[1])); if (f) placed.push([f, op]); }
    richOps.push({ ...op, content: expand(content, true) });
    rawOps.push({ ...op, content: expand(content, false) });
  }
  if (textOps.length) {
    const r = applyOps(rich, richOps);
    rich = r.markdown; notes.push(...r.notes);
    if (hasRaw) raw = applyOps(raw, rawOps).markdown;
    // a figure placed by a rewrite / replace now lives there only (a renamed section is found by its new title)
    const headingIn = (doc, op) => (op.op === 'rewrite' && op.arg ? parseSections(doc).sections.find(x => x.title === op.arg)?.heading : op.heading) || op.heading;
    for (const [f, op] of placed) {
      rich = dropFigure(rich, f, true, headingIn(rich, op));
      if (hasRaw) raw = dropFigure(raw, f, false, headingIn(raw, op));
    }
  }

  // ---- figure ops ----
  for (const op of ops.filter(o => o.op === 'figure')) {
    const f = byN.get(op.fig);
    if (!f) continue;
    if (op.action === 'remove') {
      rich = dropFigure(rich, f, true);
      if (hasRaw) raw = dropFigure(raw, f, false);
    } else if (op.action === 'link') {
      const to = byN.get(op.to);
      rich = swapFigure(rich, f, `*Same picture as [Figure](#fig:${to.file}).*`);
      if (hasRaw) raw = dropFigure(raw, f, false);
    } else if (op.action === 'move') {
      rich = dropFigure(rich, f, true);
      const r = applyOps(rich, [{ op: 'insert', heading: op.heading, arg: op.anchor, content: f.block }]);
      rich = r.markdown; notes.push(...r.notes);
      if (hasRaw && f.index != null) {
        raw = dropFigure(raw, f, false);
        raw = applyOps(raw, [{ op: 'insert', heading: op.heading, arg: op.anchor, content: `[[FRAME:${f.index}]]` }]).markdown;
      }
    } else if (op.action === 'caption') {
      const lines = split(rich);
      const i = lines.findIndex(l => FIG_LINE.exec(l)?.[2] === f.file);
      if (i >= 0 && /^\*FIG \d+ · (?:[\d:]+|web) — /.test(lines[i + 1] || '')) lines[i + 1] = lines[i + 1].replace(/^(\*FIG \d+ · (?:[\d:]+|web) — ).*$/, `$1${op.content}*`);
      else if (i >= 0) lines.splice(i + 1, 0, `*FIG ${f.n} · ${f.time || '00:00'} — ${op.content}*`);
      rich = tidy(lines);
      frames = frames.map(x => (x.filename === f.file ? { ...x, description: op.content } : x));
    } else if (op.action === 'crop') {
      frames = frames.map(x => {
        if (x.filename !== f.file) return x;
        const next = { ...x };
        if (op.crop) { if (next.cropOff) { next.crop = next.cropOff; delete next.cropOff; } else notes.push(`Figure ${f.n} has no crop box to go back to; it stays whole.`); }
        else if (next.crop) { next.cropOff = next.crop; delete next.crop; }
        return next;
      });
      notes.push(`The crop of Figure ${f.n} shows after the notes are opened again.`);
    }
  }

  // ---- numbers follow reading order; the figure list follows the notes ----
  rich = renumberFigures(rich);
  const order = new Map();
  for (const line of split(rich)) { const m = FIG_LINE.exec(line); if (m && !order.has(m[2])) order.set(m[2], Number(m[1])); }
  frames = frames.filter(x => !x.filename || x.type === 'clip' || order.has(x.filename)).map(x => (x.filename && x.type !== 'clip' ? { ...x, figure: order.get(x.filename) } : x))
    .sort((a, b) => (a.figure ?? 1e9) - (b.figure ?? 1e9));
  return { summary_raw: hasRaw ? raw : result.summary_raw, summary_markdown: rich, frames, notes };
}

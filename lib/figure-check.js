/**
 * What the Checking AI replied, and what it does to the notes (pure).
 * A reply is one Markdown document cut into "=== ..." blocks; the picture check gives each figure a verdict:
 *   teacher    nothing to learn from the picture (the teacher alone, a title slide): the figure goes
 *   text       everything on it can be written: its picture goes, whatever the notes lacked is written in its place
 *   keep       a real diagram / photo / drawing: the figure stays
 *   demo       a practical demonstration by the teacher: neighbouring ones become one clip (animated, with what was said)
 *   duplicate  the same content as another kept figure
 */
import { figureList, dropFigure, swapFigure } from './notes-figures.js';
import { renumberFigures, withoutBadVisuals } from './notes-edit.js';
import { fmtTime } from './common.js';

const HEAD = /^===[ \t]*(VIDEO|EXAMPLE|FIX|FIGURE|SLIDE|END)\b([^\n]*)$/gm;

/** The "=== KIND rest" blocks of a reply. `ended` = the closing "=== END" arrived. */
export function readBlocks(text) {
  const t = String(text || '').replace(/\r\n?/g, '\n').trim().replace(/^```(?:markdown|md)\n([\s\S]*)\n```$/i, '$1');
  const heads = [...t.matchAll(HEAD)];
  const blocks = heads.map((m, i) => ({
    kind: m[1], rest: m[2].replace(/=+\s*$/, '').trim(),
    body: t.slice(m.index + m[0].length, heads[i + 1]?.index ?? t.length).trim()
  }));
  return { blocks: blocks.filter(b => b.kind !== 'END'), ended: blocks.some(b => b.kind === 'END') };
}

/** The text check -> { videos: Map n -> body, examples: [{video, heading, json}], fixes: Map k -> markdown }. */
export function readTextCheck(text) {
  const { blocks } = readBlocks(text);
  const videos = new Map(), examples = [], fixes = new Map();
  for (const b of blocks) {
    const n = Number(/\d+/.exec(b.rest)?.[0]);
    if (b.kind === 'VIDEO' && n) videos.set(n, b.body);
    else if (b.kind === 'FIX' && n && b.body) fixes.set(n, b.body);
    else if (b.kind === 'EXAMPLE') {
      const m = /^(\d+)\s*\|\s*(.+)$/.exec(b.rest);
      const json = /```visual[ \t]*\n([\s\S]*?)\n```/.exec(b.body)?.[1];
      if (m && json) examples.push({ video: Number(m[1]), heading: m[2].replace(/^#+\s*/, '').trim(), json });
    }
  }
  return { videos, examples, fixes };
}

const VERDICT = /^(\d+)\s*\|\s*(keep|text|teacher|demo|duplicate)\b\D*(\d+)?/i;

/** The picture check -> { figures: Map n -> {verdict, other, text}, slides: Map k -> exact text | null }. */
export function readPictureCheck(text) {
  const { blocks } = readBlocks(text);
  const figures = new Map(), slides = new Map();
  for (const b of blocks) {
    if (b.kind === 'FIGURE') {
      const m = VERDICT.exec(b.rest);
      if (m) figures.set(Number(m[1]), { verdict: m[2].toLowerCase(), other: m[3] ? Number(m[3]) : null, text: b.body });
    } else if (b.kind === 'SLIDE') {
      const k = Number(/\d+/.exec(b.rest)?.[0]);
      if (k && b.body) slides.set(k, /^NOT ON (?:THE )?SLIDE\.?$/i.test(b.body) ? null : b.body.replace(/\s*\n\s*/g, ' ').slice(0, 2000));
    }
  }
  return { figures, slides };
}

const ALREADY = /^\**\s*ALREADY(?: IN (?:THE )?NOTES)?\s*\.?\s*\**$/i;
const SPOKEN_GAP = 4; // seconds of speech before the first picture of a clip that still belong to it

/** The speech between two moments, as one line. */
const spoken = (segments, from, to, max = 320) => {
  const s = segments.filter(x => x.start >= from && x.start < to).map(x => x.text).join(' ').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max).replace(/\s+\S*$/, '') + '…' : s;
};

/** Give each key picture of a clip what was said until the next one. In-between pictures carry no words of their own. */
export function clipShots(shots, segments) {
  const sorted = [...shots].sort((a, b) => a.t - b.t);
  const keys = sorted.filter(s => !s.tween);
  return sorted.map(s => {
    const i = keys.indexOf(s);
    return { src: s.src, at: fmtTime(s.t), ...(s.tween ? { tween: true } : { say: spoken(segments, i === 0 ? s.t - SPOKEN_GAP : s.t, keys[i + 1]?.t ?? s.t + 12) }) };
  });
}

export function clipBlock(clip, segments) {
  const shots = clipShots(clip.shots, segments);
  const times = clip.shots.map(s => s.t);
  const title = `Demonstration in the lecture (${fmtTime(Math.min(...times))}–${fmtTime(Math.max(...times))})`;
  return '```clip\n' + JSON.stringify({ title, shots }) + '\n```';
}

/** Demonstration figures that belong together: the same video, no more than `gap` seconds apart. */
export function groupDemos(figures, gap = 90) {
  const sorted = [...figures].sort((a, b) => String(a.video || '').localeCompare(String(b.video || '')) || a.t - b.t);
  const groups = [];
  for (const f of sorted) {
    const g = groups.at(-1);
    if (g && g.video === (f.video || null) && f.t - g.figures.at(-1).t <= gap) g.figures.push(f);
    else groups.push({ video: f.video || null, figures: [f] });
  }
  return groups;
}

/** Each figure of the saved notes with its time and video. */
export function figuresWithTime(result) {
  const frames = new Map((result.frames || []).filter(f => f.filename).map(f => [f.filename, f]));
  return figureList(result).map(f => {
    const frame = frames.get(f.file) || {};
    return { ...f, t: Number(frame.timestamp_seconds) || 0, video: frame.sourceVideo || null, web: frame.type === 'web' };
  });
}

/**
 * Apply the verdicts to both copies of the notes and the frame list. Nothing is lost on a doubtful answer: a "text" verdict with
 * no text keeps the picture, a duplicate of a figure that goes keeps this one, and pictures added from the web are never judged.
 * @param {object} result
 * @param {Map<number,{verdict:string,other:number|null,text:string}>} verdicts by figure number
 * @param {{ transcripts?: {title: string|null, segments: object[]}[], tweens?: Map<string, {t:number, filename:string}[]> }} [o]
 *   tweens: extra stills of a demonstration, keyed by the filename of its first picture
 */
export function applyFigureVerdicts(result, verdicts, { transcripts = [], tweens = new Map() } = {}) {
  const figures = figuresWithTime(result);
  const byN = new Map(figures.map(f => [f.n, f]));
  const of = f => (f.web ? { verdict: 'keep' } : verdicts.get(f.n) || { verdict: 'keep' });
  const stays = n => byN.has(n) && ['keep', 'demo'].includes(of(byN.get(n)).verdict);
  let rich = result.summary_markdown, raw = result.summary_raw || '';
  const hasRaw = !!result.summary_raw;
  const gone = new Set(), report = { removed: 0, texted: 0, duplicates: 0, clips: 0 };
  const remove = f => { rich = dropFigure(rich, f, true); if (hasRaw) raw = dropFigure(raw, f, false); gone.add(f.file); };
  const replace = (f, text) => {
    rich = swapFigure(rich, f, `\n${text}\n`);
    if (hasRaw) raw = f.index != null && raw.includes(`[[FRAME:${f.index}]]`) ? dropFigure(raw.replace(`[[FRAME:${f.index}]]`, () => `\n${text}\n`), f, false) : raw;
    gone.add(f.file);
  };
  for (const f of figures) {
    const v = of(f);
    if (v.verdict === 'teacher') { remove(f); report.removed++; }
    else if (v.verdict === 'duplicate' && v.other !== f.n && stays(v.other)) { remove(f); report.duplicates++; }
    else if (v.verdict === 'text') {
      const body = String(v.text || '').trim();
      if (ALREADY.test(body)) { remove(f); report.texted++; continue; }
      const clean = withoutBadVisuals(body.replace(/\[\[[^\]]*\]\]/g, '')).content?.trim();
      if (clean) { replace(f, clean); report.texted++; }
    }
  }
  const clipFrames = [];
  let nextIndex = Math.max(0, ...(result.frames || []).map(f => Number(f.index) || 0)) + 1;
  for (const group of groupDemos(figures.filter(f => !gone.has(f.file) && of(f).verdict === 'demo'))) {
    const extra = tweens.get(group.figures[0].file) || [];
    if (group.figures.length + extra.length < 3) continue; // one or two pictures stay ordinary figures
    const segments = (transcripts.find(v => v.title === group.video) || transcripts[0])?.segments || [];
    const shots = [...group.figures.map(f => ({ src: `images/${f.file}`, t: f.t })), ...extra.map(x => ({ src: `images/${x.filename}`, t: x.t, tween: true }))];
    const block = clipBlock({ shots }, segments);
    // the clip stands where the first of its pictures stands in the notes
    const [first, ...rest] = [...group.figures].sort((a, b) => a.n - b.n);
    replace(first, block);
    for (const f of rest) remove(f);
    for (const f of group.figures) clipFrames.push({ file: f.file });
    for (const x of extra) clipFrames.push({ file: x.filename, frame: { index: nextIndex++, filename: x.filename, timestamp_seconds: x.t, time: fmtTime(x.t), ...(group.video ? { sourceVideo: group.video } : {}) } });
    report.clips++;
  }
  // "Same picture as Figure n" pointing at a picture that is gone says nothing
  const dangling = md => md.split('\n').filter(line => !(/^\*(?:Same picture as|Shown earlier:)/.test(line) &&
    [...line.matchAll(/\(#fig:([^)\s]+)\)/g)].every(m => gone.has(m[1])) && /#fig:/.test(line))).join('\n');
  rich = renumberFigures(dangling(rich)).replace(/\n{3,}/g, '\n\n');
  if (hasRaw) raw = dangling(raw).replace(/\n{3,}/g, '\n\n');
  const order = new Map();
  for (const m of rich.matchAll(/^!\[Figure (\d+):[^\n]*\]\(images\/([^)\s]+)\)[ \t]*$/gm)) if (!order.has(m[2])) order.set(m[2], Number(m[1]));
  const inClip = new Set(clipFrames.map(c => c.file));
  const frames = [...(result.frames || []), ...clipFrames.map(c => c.frame).filter(Boolean)].flatMap(f => {
    if (inClip.has(f.filename)) return [{ ...f, type: 'clip', figure: null }];
    if (!f.filename || f.type === 'clip') return [f];
    return order.has(f.filename) ? [{ ...f, figure: order.get(f.filename) }] : [];
  }).sort((a, b) => (a.figure ?? 1e9) - (b.figure ?? 1e9));
  return { summary_markdown: rich, summary_raw: hasRaw ? raw : result.summary_raw, frames, report };
}

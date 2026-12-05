/**
 * Small pure steps over written notes, shared by the pipeline and by the checks (lib/note-repair.js): topic times, what a transcript
 * check may add where, and interactive examples. No storage, no network.
 */
import { completeWriterPrefix, takeLectureMetadata, takeWriterCoverage } from './coverage.js';
import { renderVisual, readVisual } from './textbook-visuals.js';
import { fmtTime } from './common.js';

const unfenceAll = text => String(text || '').trim().replace(/^```(?:markdown|md|json)?[ \t]*\n([\s\S]*)\n```$/i, '$1').trim();
const seconds = t => String(t).split(':').reduce((a, p) => a * 60 + Number(p), 0);
const HEAD = /^###[ \t]+(.*?)(?:[ \t]*\((\d{1,3}:\d{2}(?::\d{2})?)\))?[ \t]*$/;

/** Notes cut at their ### headings (fences respected): [{ head, title, time (seconds or null), text }]; the first may be a preface. */
export function topicBlocks(notes) {
  const blocks = [];
  let lines = [], fence = '';
  const push = () => {
    if (!lines.length) return;
    const m = HEAD.exec(lines[0]);
    blocks.push({ head: m ? lines[0] : '', title: m ? m[1] : '', time: m?.[2] ? seconds(m[2]) : null, text: lines.join('\n') });
  };
  for (const line of String(notes || '').split('\n')) {
    if (!fence && /^#{1,3}[ \t]/.test(line) && lines.length) { push(); lines = []; }
    const marker = /^\s*(```|~~~)/.exec(line)?.[1];
    if (marker && (!fence || marker === fence)) fence = fence ? '' : marker;
    lines.push(line);
  }
  push();
  return blocks;
}
const joinBlocks = blocks => blocks.map(b => b.text).join('\n');

// ---- topic times --------------------------------------------------------------------------------------------------

const wordsOf = text => new Set(String(text || '').toLowerCase().match(/[a-z][a-z0-9-]{3,}/g) || []);

/** The best 2-minute stretch of one video's speech for a topic: { at, score } (score = rare shared words). */
function bestMoment(words, segments, weight) {
  let best = { at: null, score: 0 };
  for (let i = 0; i < segments.length; i++) {
    const seen = new Set();
    let score = 0;
    for (let j = i; j < segments.length && segments[j].start < segments[i].start + 120; j++) {
      for (const w of segments[j].words) if (words.has(w) && !seen.has(w)) { seen.add(w); score += weight(w); }
    }
    if (score > best.score) best = { at: segments[i].start, score };
  }
  return best;
}

/**
 * A combined batch has one timeline. A writer that leaves a heading without a time, writes a time outside every video, or writes a
 * video's OWN clock (so video 3's topics land inside video 1) is corrected from the speech: each doubtful topic goes to the video and
 * minute whose words it shares. Headings that already sit in the right video are not touched. Pure.
 * @returns {{ notes: string, fixed: number }}
 */
export function repairTopicTimes(notes, videos, segments) {
  if (!videos?.length || !segments?.length) return { notes, fixed: 0 };
  const speech = videos.map(v => segments.filter(s => s.start >= v.start && s.start < v.end).map(s => ({ start: s.start, words: wordsOf(s.text) })));
  const count = new Map();
  let total = 0;
  for (const list of speech) for (const s of list) { total++; for (const w of s.words) count.set(w, (count.get(w) || 0) + 1); }
  const weight = w => Math.log((total + 1) / ((count.get(w) || 0) + 1));
  const blocks = topicBlocks(notes);
  const videoAt = t => videos.findIndex(v => t != null && t >= v.start && t < v.end);
  const topics = blocks.filter(b => b.head.startsWith('### '));
  const scores = new Map(topics.map(b => { const words = wordsOf(b.text); return [b, speech.map(list => bestMoment(words, list, weight))]; }));
  let fixed = 0;
  const retime = (b, at) => {
    b.time = Math.floor(at);
    b.head = `### ${b.title} (${fmtTime(b.time)})`;
    b.text = b.head + b.text.slice((b.text + '\n').indexOf('\n'));
    fixed++;
  };
  for (const b of topics) {
    if (videoAt(b.time) >= 0) continue;
    const by = scores.get(b);
    const k = by.reduce((best, s, i) => (s.score > by[best].score ? i : best), 0);
    if (by[k].score > 0) retime(b, by[k].at);
  }
  videos.forEach((video, k) => {
    if (topics.some(b => videoAt(b.time) === k)) return;
    for (const b of topics) {
      const now = videoAt(b.time), by = scores.get(b);
      if (now < 0 || !by[k].score || by[k].score < by[now].score * 1.4 || by.some(s => s.score > by[k].score)) continue;
      // never empty the video the topic is taken from
      if (topics.filter(x => videoAt(x.time) === now).length < 2) continue;
      const local = b.time < video.end - video.start ? video.start + b.time : null;
      retime(b, local != null && Math.abs(local - by[k].at) < 300 ? local : by[k].at);
    }
  });
  if (!fixed) return { notes, fixed };
  // keep the topics in lecture order (a re-timed topic moves with its text)
  const first = blocks.findIndex(b => b.head.startsWith('### '));
  const body = blocks.slice(first);
  const ordered = body.every(b => b.head.startsWith('### ') && b.time != null) ? [...body].sort((a, b) => a.time - b.time) : body;
  return { notes: joinBlocks([...blocks.slice(0, first), ...ordered.map(b => ({ ...b, text: b.text.trimEnd() + '\n' }))]).trim(), fixed };
}

/** The audit reply -> additions Markdown, '' when nothing is missing, null when it cannot be read. */
export function readAudit(text) {
  const md = takeWriterCoverage(takeLectureMetadata(unfenceAll(text)).md).md.trim();
  const at = md.search(/^###[ \t]/m);
  if (at >= 0) return completeWriterPrefix(md.slice(at)).text.replace(/^[ \t]*NOTHING_MISSING[ \t]*$/gm, '').trim();
  return /\bNOTHING_MISSING\b/.test(md) ? '' : null;
}

/** Keep only additions that belong to this window, and give an addition the existing heading of the same topic. Pure. */
export function fitAdditions(notes, additions, window) {
  const have = topicBlocks(notes).filter(b => b.head);
  const name = t => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return topicBlocks(additions).filter(b => b.head.startsWith('### ')).flatMap(b => {
    const body = b.text.slice((b.text + '\n').indexOf('\n') + 1).trim();
    if (!body) return [];
    const same = have.find(h => h.head.trim() === b.head.trim()) ||
      have.find(h => name(h.title) === name(b.title) && (b.time == null || h.time == null || Math.abs(h.time - b.time) < window.to - window.from));
    if (same) return [`${same.head.trim()}\n${body}`];
    if (b.time == null || b.time < window.from - 60 || b.time > window.to + 60) return [];
    const at = Math.min(Math.max(b.time, Math.ceil(window.from)), Math.floor(window.to));
    return [`### ${b.title} (${fmtTime(at)})\n${body}`];
  }).join('\n\n');
}

// ---- interactive examples -----------------------------------------------------------------------------------------

const VISUAL_BLOCK = /^[ \t>]*```visual[ \t]*\n([\s\S]*?)\n[ \t>]*```[ \t]*$/gm;
export const isLive = json => renderVisual(json, true).includes('data-study-visual=');

/** How many visuals in these notes can actually be played with (sliders or answers). */
export const interactiveCount = notes => [...String(notes || '').matchAll(VISUAL_BLOCK)].filter(m => isLive(m[1].replace(/^[ \t]*>[ \t]?/gm, ''))).length;

/** How many more interactive examples these notes should get: about one per three topics, at least two, at most twelve. */
export function illustrationsWanted(notes) {
  const topics = topicBlocks(notes).filter(b => b.head.startsWith('### ')).length;
  if (!topics) return 0;
  return Math.max(0, Math.min(12, Math.max(Math.min(2, topics), Math.ceil(topics / 3))) - interactiveCount(notes));
}

export const exampleBlock = json => `**Try it yourself** (drag the sliders in the preview or HTML version; print shows the starting values):\n\n\`\`\`visual\n${json}\n\`\`\``;

/** Append text to the n-th ### topic (0-based) for each { topic, text }; the rest of the notes is untouched. Pure. */
export function appendToTopics(notes, placed) {
  const blocks = topicBlocks(notes);
  const topics = blocks.filter(b => b.head.startsWith('### '));
  for (const item of placed) {
    const block = topics[item.topic];
    if (block) block.text = `${block.text.trimEnd()}\n\n${item.text}\n`;
  }
  return joinBlocks(blocks);
}

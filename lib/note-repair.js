/**
 * THE CHECKS, and "Finish with AI". One engine, used at the end of a run and on saved notes, working only from what is saved with
 * them (the transcript and slide text in result.sourceRecord, the figure pictures, the coverage report). Only the Checking AI and the
 * Cheap AI pool do this work, in as few calls as possible:
 *   1. ONE picture call  [TASK:FIGCHECK]  every figure (teacher / text / keep / demonstration / duplicate) + unconfirmed slide quotes
 *   2. ONE text call     [TASK:AUDIT]     the whole transcript against the notes, interactive examples, broken maths
 * Data travels as files; the reply is Markdown and, if it hits the output limit, is continued where it stopped.
 */
import { appendToTopics, exampleBlock, fitAdditions, illustrationsWanted, isLive, readAudit, topicBlocks } from './quality.js';
import { mergeWriterDetails } from './coverage.js';
import { completeParts } from './md-parts.js';
import { lintSection } from './lint.js';
import { textCheckPrompt, pictureCheckPrompt, checkContinuePrompt, fixMathBatchPrompt, fixMathFile, readMathBatch } from './prompts.js';
import { readVisual, VISUAL_GUIDE_BASE } from './textbook-visuals.js';
import { applyFigureVerdicts, figuresWithTime, groupDemos, readPictureCheck, readTextCheck } from './figure-check.js';
import { modelView } from './notes-figures.js';
import { checkRefs } from './settings.js';
import { generate } from './llm.js';
import { fmtTime } from './common.js';
import { cleanNotes } from './notes-clean.js';

const secs = t => String(t).split(':').reduce((a, p) => a * 60 + Number(p), 0);

/**
 * The saved transcript, per video. A single lecture has one list; combined notes keep one block per batch, headed by
 * "start–end — title" lines, and their notes use each video's own clock. Pure.
 * @returns {{ title: string|null, segments: {start:number,end:number,text:string}[] }[]}
 */
export function savedTranscripts(record) {
  const videos = [];
  let batch = [], open = [], speech = false, single = null;
  for (const line of String(record || '').replace(/\r\n?/g, '\n').split('\n')) {
    const head = /^(\d+(?::\d{2}){1,2})–(\d+(?::\d{2}){1,2}) — (.+)$/.exec(line);
    if (head) {
      if (!open.length) batch = [];
      const video = { title: head[3].trim(), start: secs(head[1]), end: secs(head[2]), segments: [] };
      open.push(video); batch.push(video); videos.push(video); speech = false; continue;
    }
    if (/^TRANSCRIPT\s*$/.test(line)) { speech = true; open = []; continue; }
    if (/^FRAME OCR\s*$/.test(line)) { speech = false; continue; }
    const m = speech && /^\[(\d+:\d{2}(?::\d{2})?)\]\s*(.*)$/.exec(line);
    if (!m || !m[2].trim()) continue;
    const at = secs(m[1]);
    if (!batch.length) {
      if (!single) { single = { title: null, start: 0, end: Infinity, segments: [] }; videos.push(single); }
      single.segments.push({ start: at, end: at + 10, text: m[2] });
    } else {
      const video = batch.find(v => at >= v.start && at <= v.end) || batch.at(-1);
      video.segments.push({ start: Math.max(0, at - video.start), end: Math.max(0, at - video.start) + 10, text: m[2] });
    }
  }
  return videos.map(({ title, segments }) => ({ title, segments }));
}

/** The "## Detailed notes" part of a notes document: { before, body, after }. Pure. */
export function detailedPart(markdown) {
  const lines = String(markdown || '').split('\n');
  const start = lines.findIndex(l => /^##\s+Detailed notes\s*$/i.test(l));
  if (start < 0) return null;
  let end = lines.length, fence = '';
  for (let i = start + 1; i < lines.length; i++) {
    const marker = /^\s*(```|~~~)/.exec(lines[i])?.[1];
    if (marker && (!fence || marker === fence)) fence = fence ? '' : marker;
    if (!fence && /^##\s+(?!Chapter:)/i.test(lines[i])) { end = i; break; }
  }
  return { before: lines.slice(0, start + 1).join('\n'), body: lines.slice(start + 1, end).join('\n'), after: lines.slice(end).join('\n') };
}
const joinDetailed = p => [p.before, '', p.body.trim(), '', p.after].join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();

/** Combined notes cut where a new video starts: [{ video (title or null), mark: the heading lines, body }]. Pure. */
export function videoRegions(body, titles) {
  const regions = [{ video: null, mark: '', body: [] }];
  for (const line of body.split('\n')) {
    const m = /^(?:#### Video:|## Chapter:)\s*(.+?)\s*$/.exec(line);
    if (m) {
      const last = regions.at(-1);
      const video = titles.includes(m[1]) ? m[1] : null;
      if (!last.body.join('').trim() && last.mark) { last.mark += '\n\n' + line; last.video = video || last.video; }
      else regions.push({ video, mark: line, body: [] });
      continue;
    }
    regions.at(-1).body.push(line);
  }
  return regions.map(r => ({ ...r, body: r.body.join('\n').trim() })).filter(r => r.mark || r.body);
}
const joinRegions = regions => regions.map(r => [r.mark, r.body].filter(Boolean).join('\n\n')).join('\n\n');

/** Both copies of the notes cut into one region per transcript (a single lecture is one region). */
function regionsFor(raw, rich, transcripts) {
  const rawPart = detailedPart(raw), richPart = detailedPart(rich);
  if (!rawPart || !richPart) return null;
  const titles = transcripts.map(v => v.title).filter(Boolean);
  const cut = part => (titles.length ? videoRegions(part.body, titles) : [{ video: null, mark: '', body: part.body.trim() }]);
  const a = cut(rawPart), b = cut(richPart);
  const pairs = transcripts.map((video, n) => {
    const find = list => {
      if (video.title == null || (transcripts.length === 1 && list.length === 1)) return list[0];
      let r = list.find(x => x.video === video.title);
      if (!r) { r = { video: video.title, mark: `#### Video: ${video.title}`, body: '' }; list.push(r); }
      return r;
    };
    return { n: n + 1, video, raw: find(a), rich: find(b) };
  });
  return { pairs, join: () => ({ raw: joinDetailed({ ...rawPart, body: joinRegions(a) }), rich: joinDetailed({ ...richPart, body: joinRegions(b) }) }) };
}

const OLD_NOTICE = /^> \*\*([^*\n]+?)(?: \(([\d:]+)\))?:\*\* (.+)\n> \*The wording above could not be confirmed letter for letter:[^\n]*\*$/gm;

/** Slide passages still unconfirmed: the ones a run listed, and the ones older notes marked with the long OCR notice. Pure. */
export function pendingSlidesOf(result) {
  const out = [...(result.pendingSlides || [])];
  for (const m of String(result.summary_markdown || '').matchAll(OLD_NOTICE)) {
    const file = /\(#fig:([^)\s]+)\)/.exec(m[0])?.[1] || (() => {
      const number = /\]\(#fig-(\d+)\)/.exec(m[0])?.[1];
      return number && (result.frames || []).find(f => String(f.figure) === number)?.filename;
    })();
    if (file && !out.some(p => p.passage === m[3])) out.push({ passage: m[3], type: /definition/i.test(m[1]) ? 'definition' : 'quote', line: m[0].split('\n')[0], filename: file });
  }
  return out;
}

const brokenMath = markdown => topicBlocks(detailedPart(markdown)?.body || '').filter(b => b.head && lintSection(b.text).needsAi).map(b => b.text.trim());
const unmatchedOf = result => (result.coverage || []).flatMap(c => c.unmatched || []);
const COVERAGE_WARNING = /coverage|missing (?:lecture )?details|MISSING_DETAILS|follow-up|valid video timestamp/i;
const judgedFigures = result => figuresWithTime(result).filter(f => !f.web);

/** What is left to do, in words for the dialog. Pure. */
export function diagnose(result, settings = {}) {
  const items = [];
  const figures = settings.figureReview !== false && !result.figureReviewedAt ? judgedFigures(result).length : 0;
  if (figures) items.push({ id: 'figures', text: `Check all ${figures} figure(s): drop teacher-only and title pictures, write text slides as text, turn demonstrations into a clip.` });
  const slides = pendingSlidesOf(result).length;
  if (slides) items.push({ id: 'slides', text: `Read ${slides} unconfirmed slide passage(s) off the slide pictures.` });
  const transcripts = savedTranscripts(result.sourceRecord);
  const minutes = Math.round(transcripts.reduce((s, v) => s + (v.segments.at(-1)?.start || 0), 0) / 60);
  const unmatched = unmatchedOf(result).length;
  const warnings = (result.pipeline?.warnings || []).filter(w => COVERAGE_WARNING.test(w)).length;
  if (settings.transcriptAudit !== false && transcripts.some(v => v.segments.length) && (!result.auditedAt || unmatched || warnings)) {
    items.push({ id: 'audit', text: `Check the whole transcript (about ${minutes} min) against the notes in one call and add what is missing${unmatched ? `, starting with ${unmatched} unconfirmed point(s)` : ''}.` });
  }
  const examples = settings.interactiveExamples === false || result.technical === false || result.examplesAt ? 0 : illustrationsWanted(detailedPart(result.summary_markdown)?.body || '');
  if (examples) items.push({ id: 'examples', text: `Add up to ${examples} interactive example(s) (sliders and quizzes).` });
  const math = brokenMath(result.summary_markdown).length;
  if (math) items.push({ id: 'math', text: `Repair the maths in ${math} section(s).` });
  return items;
}

const hashOf = text => { let h = 5381; for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0; return h.toString(36); };
const MAX_OUTPUT = 32000;

/**
 * One checking call: the Checking AI, then the Cheap AI pool. A reply cut at the output limit is continued in the same conversation
 * until it is whole. `cache` (a plain object) keeps good replies, so a resumed run does not pay for them again.
 */
function asker(settings, { signal, ai, spent, cache }) {
  const dead = new Set();
  const count = reply => { spent.in += reply.usage?.in || 0; spent.out += reply.usage?.out || 0; spent.calls++; };
  return async ({ prompt, attachments = [], images = [] }, valid) => {
    const key = hashOf(prompt + attachments.map(a => a.text).join('\u0001') + images.map(i => i.b64.length).join(','));
    if (cache?.[key] && valid(cache[key])) return cache[key];
    const refs = checkRefs(settings);
    let failure;
    for (const ref of refs) {
      const id = `${ref.provider.id}|${ref.model}`;
      if (dead.has(id) && refs.some(r => !dead.has(`${r.provider.id}|${r.model}`))) continue;
      // the Claude CLI gets real files in a folder and writes its answer to a Markdown file (bridge/bundle.mjs)
      const bundle = ref.provider.type === 'claudecli' && settings.bundleFiles !== false;
      const base = { prompt, attachments, images, maxTokens: MAX_OUTPUT, temperature: 0.2, level: settings.thinkingLevel, signal, bundle };
      try {
        let first;
        try { first = await ai(ref.provider, ref.model, base); } catch (error) {
          if (!/max_?(?:completion_|output_?)?tokens|maximum.*(?:output|tokens)/i.test(error?.message || '')) throw error;
          base.maxTokens = 8000;
          first = await ai(ref.provider, ref.model, base);
        }
        count(first);
        // cut = the service says so, or the closing line never came (asked for once more: a CLI that stopped between two files)
        const closes = prompt.includes('=== END');
        let nudged = false;
        const whole = await completeParts({
          first, cut: (reply, text) => !!reply.truncated || (closes && !nudged && !/^=== END[ \t]*$/m.test(text)), maxParts: 12,
          more: async (text, last) => {
            if (!last.truncated) nudged = true;
            const next = await ai(ref.provider, ref.model, { ...base, prompt: checkContinuePrompt(text), attachments: [], images: [], session: last.session,
              history: [{ role: 'user', prompt, attachments, images }, { role: 'assistant', text }] });
            count(next);
            return next;
          }
        });
        if (whole.truncated) throw new Error(`${ref.model} could not finish its reply within the output limit.`);
        if (valid(whole.text)) { if (cache) cache[key] = whole.text; return whole.text; }
        failure = new Error(`${ref.model} gave an unreadable reply.`);
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error;
        if ([401, 403, 404].includes(error?.status) || /hit your [^.]{0,30}limit|usage limit|limit · resets|insufficient_quota/i.test(error?.message || '')) dead.add(id);
        failure = error;
      }
    }
    throw failure || new Error('No usable Checking AI or Cheap AI is set up. Choose one in Options.');
  };
}

const PICTURE_BYTES = 14e6, PICTURE_COUNT = 90;

/** Pictures in as few requests as their size allows (the Claude CLI takes files: no limit; Gemini web takes 10 files with the text files). */
function pictureBatches(items, { unlimited = false, count = PICTURE_COUNT } = {}) {
  if (unlimited) return items.length ? [items] : [];
  const out = [];
  let cur = [], size = 0;
  for (const item of items) {
    if (cur.length && (cur.length >= count || size + item.image.b64.length > PICTURE_BYTES)) { out.push(cur); cur = []; size = 0; }
    cur.push(item); size += item.image.b64.length;
  }
  if (cur.length) out.push(cur);
  return out;
}

/** The stills between the pictures of a demonstration, so the clip moves. Best effort: without the video the clip keeps its pictures. */
async function demoStills(demos, capture, onProgress) {
  const tweens = new Map(), pictures = [];
  if (!capture) return { tweens, pictures };
  let k = 0;
  for (const group of groupDemos(demos)) {
    const times = group.figures.map(f => f.t), from = Math.max(0, Math.min(...times) - 3), to = Math.max(...times) + 8;
    const step = Math.max(1.5, (to - from) / 80);
    const want = [];
    for (let t = from; t <= to; t += step) if (times.every(x => Math.abs(x - t) > step / 2)) want.push(Math.round(t * 10) / 10);
    k++;
    onProgress(`Recording demonstration ${k} from the video`);
    try {
      const got = await capture(group.video, want);
      const stamp = Date.now().toString(36);
      const list = got.map((x, i) => ({ t: x.t, filename: `clip-${stamp}-${k}-${i + 1}.jpg`, blob: x.blob }));
      tweens.set(group.figures[0].file, list.map(({ t, filename }) => ({ t, filename })));
      pictures.push(...list.map(({ filename, blob }) => ({ file: filename, blob })));
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      console.warn('[Vid2Study] demonstration stills not captured:', error?.message);
    }
  }
  return { tweens, pictures };
}

/**
 * Do the checks. Nothing is saved here: the caller commits `patch` and stores `pictures`.
 * @param {{ result: object, settings: object, signal?: AbortSignal, onProgress?: (text: string) => void,
 *   loadImage?: (filename: string) => Promise<{mime: string, b64: string}|null>,
 *   capture?: (videoTitle: string|null, times: number[]) => Promise<{t: number, blob: Blob}[]>,
 *   ai?: typeof generate, steps?: Set<string>, strict?: boolean, cache?: object }} o
 *   strict: a failing step throws (the run pauses) instead of being reported.
 * @returns {Promise<{ patch: object, done: string[], left: string[], pictures: {file:string, blob:Blob}[], usage: {in:number,out:number,calls:number} }>}
 */
export async function finishNotes({ result, settings, signal, onProgress = () => {}, loadImage = async () => null, capture = null, ai = generate, steps, strict = false, cache = null }) {
  const done = [], left = [], pictures = [], spent = { in: 0, out: 0, calls: 0 };
  const todo = steps || new Set(diagnose(result, settings).map(i => i.id));
  let current = { ...result };
  const patch = {};
  const ask = asker(settings, { signal, ai, spent, cache });
  const step = async (name, work) => {
    try { await work(); } catch (error) {
      if (strict || signal?.aborted || error?.name === 'AbortError') throw error;
      left.push(`${name}: ${error.message || error}`);
    }
  };
  const set = fields => { Object.assign(patch, fields); current = { ...current, ...fields }; };
  const transcripts = savedTranscripts(current.sourceRecord).filter(v => v.segments.length);

  // ---------- 1. the picture call ----------
  if (todo.has('figures') || todo.has('slides')) await step('Pictures', async () => {
    const figures = todo.has('figures') ? judgedFigures(current) : [];
    const pending = todo.has('slides') ? pendingSlidesOf(current) : [];
    const items = [], unread = [];
    for (const f of figures) {
      const image = await loadImage(f.file);
      if (image) items.push({ figure: f, image });
    }
    for (const p of pending) {
      const image = await loadImage(p.filename);
      if (image) items.push({ slide: p, image }); else unread.push(p);
    }
    if (!items.length) { if (pending.length) { set({ pendingSlides: unread }); left.push(`${unread.length} slide passage(s) have no saved picture.`); } return; }
    const view = detailedPart(modelView(current))?.body || modelView(current);
    const verdicts = new Map(), readings = new Map();
    const type = checkRefs(settings)[0]?.provider.type;
    const batches = pictureBatches(items, { unlimited: type === 'claudecli' && settings.bundleFiles !== false, count: type === 'geminiweb' ? 7 : PICTURE_COUNT });
    for (const [b, batch] of batches.entries()) {
      onProgress(`Checking ${items.length} picture(s)${batches.length > 1 ? `, part ${b + 1}/${batches.length}` : ''}`);
      const shown = batch.filter(x => x.figure), slides = batch.filter(x => x.slide);
      const about = f => {
        const video = transcripts.find(v => v.title === f.video) || transcripts[0];
        const said = (video?.segments || []).filter(s => s.start >= f.t - 8 && s.start <= f.t + 20).map(s => s.text).join(' ').replace(/\s+/g, ' ').slice(0, 400);
        return `Figure ${f.n} | ${fmtTime(f.t)}${f.video ? ` in "${f.video}"` : ''} | section: ${f.heading?.replace(/^#+\s*/, '') || '-'} | caption: ${f.caption} | speech: "${said}"`;
      };
      const text = await ask({
        prompt: pictureCheckPrompt({
          images: batch.map(x => (x.figure ? `Figure ${x.figure.n}` : `Slide ${slides.indexOf(x) + 1}`)), figures: shown.length, slides: slides.length
        }),
        attachments: [
          ...(shown.length ? [{ name: 'figures.md', text: shown.map(x => about(x.figure)).join('\n') }, { name: 'notes.md', text: view }] : []),
          ...(slides.length ? [{ name: 'slides.txt', text: slides.map((x, i) => `${i + 1}. ${x.slide.passage}`).join('\n') }] : [])
        ],
        images: batch.map(x => ({ ...x.image, label: x.figure ? `F${x.figure.n} = Figure ${x.figure.n}` : `Slide ${slides.indexOf(x) + 1}` }))
      }, reply => { const r = readPictureCheck(reply); return r.figures.size > 0 || r.slides.size > 0; });
      const got = readPictureCheck(text);
      for (const x of shown) { const v = got.figures.get(x.figure.n); if (v) verdicts.set(x.figure.n, v); }
      slides.forEach((x, i) => { if (got.slides.has(i + 1)) readings.set(x.slide, got.slides.get(i + 1)); else unread.push(x.slide); });
    }
    if (pending.length) {
      let raw = current.summary_raw, rich = current.summary_markdown, fixed = 0;
      for (const [{ filename, ...item }, exact] of readings) {
        const next = exact ? `> **Slide ${item.type}:** “${exact.replace(/^[“"]|[”"]$/g, '')}”` : item.passage;
        const swap = md => md?.split('\n').map(line => (line === item.line || (/^> \*\*/.test(line) && line.endsWith(item.passage)) ? next : line)).join('\n');
        raw = swap(raw); rich = swap(rich); fixed++;
      }
      set({ summary_raw: raw, summary_markdown: rich, pendingSlides: unread });
      if (fixed) done.push(`Read ${fixed} slide passage(s) from the pictures.`);
      if (unread.length) left.push(`${unread.length} slide passage(s) have no saved picture or no model could read it.`);
    }
    if (figures.length) {
      const demos = judgedFigures(current).filter(f => verdicts.get(f.n)?.verdict === 'demo');
      const stills = await demoStills(demos, capture, onProgress);
      const applied = applyFigureVerdicts(current, verdicts, { transcripts, tweens: stills.tweens });
      pictures.push(...stills.pictures);
      const { report, ...fields } = applied;
      const missed = items.filter(x => x.figure && !verdicts.has(x.figure.n)).length + figures.length - items.filter(x => x.figure).length;
      set({ ...fields, ...(missed ? {} : { figureReviewedAt: Date.now() }) });
      const said = [report.removed && `${report.removed} teacher / title picture(s) removed`, report.texted && `${report.texted} text slide(s) written as text`,
        report.duplicates && `${report.duplicates} repeat(s) removed`, report.clips && `${report.clips} demonstration clip(s) made`].filter(Boolean);
      done.push(said.length ? `Figures: ${said.join(', ')}.` : 'The figures were checked: all are worth keeping.');
      if (missed) left.push(`${missed} figure(s) got no verdict and were left as they were.`);
    }
  });

  // ---------- 2. the text call ----------
  const attempted = new Set();
  if (todo.has('audit') || todo.has('examples') || todo.has('math')) await step('Text check', async () => {
    const audit = todo.has('audit') && transcripts.length > 0;
    const videos = transcripts.length ? transcripts : [{ title: null, segments: [] }];
    const regions = regionsFor(current.summary_raw ?? current.summary_markdown, current.summary_markdown, videos);
    if (!regions) { if (audit) left.push('Transcript check: these notes have no "Detailed notes" section.'); return; }
    const want = todo.has('examples') && current.technical !== false ? illustrationsWanted(detailedPart(current.summary_markdown).body) : 0;
    const broken = todo.has('math') ? [...brokenMath(current.summary_markdown).map(text => ({ copy: 'rich', text })), ...(current.summary_raw ? brokenMath(current.summary_raw).map(text => ({ copy: 'raw', text })) : [])] : [];
    if (!audit && !want && !broken.length) return;
    const head = p => `=== VIDEO ${p.n}${p.video.title ? `: ${p.video.title}` : ''}`;
    const attachments = [
      ...(audit ? [{ name: 'transcript.txt', text: regions.pairs.map(p => `${head(p)}\n${p.video.segments.map(s => `[${fmtTime(s.start)}] ${s.text}`).join('\n')}`).join('\n\n') }] : []),
      { name: 'notes.md', text: regions.pairs.map(p => `${head(p)}\n${p.raw.body.replace(/^\[\[FRAME:\d+\]\]\n?/gm, '')}`).join('\n\n') },
      ...(broken.length ? [{ name: 'broken.md', text: broken.map((x, i) => `=== FIX ${i + 1}\n${x.text}`).join('\n\n') }] : [])
    ];
    broken.forEach(x => attempted.add(x.text));
    const known = unmatchedOf(current).map(u => `${u.video ? `${u.video}, ` : ''}${u.item}`);
    onProgress(audit ? 'Checking the whole transcript against the notes' : 'Checking the notes');
    const text = await ask({
      prompt: textCheckPrompt({ audit, examples: want, fixes: broken.length, known: audit ? known : [], videos: regions.pairs.length, guide: want ? VISUAL_GUIDE_BASE : '' }),
      attachments
    }, reply => { const r = readTextCheck(reply); return audit ? [...r.videos.values()].some(v => readAudit(v) !== null) : r.examples.length + r.fixes.size > 0 || /^=== END/m.test(reply); });
    const reply = readTextCheck(text);
    if (audit) {
      let added = 0;
      const unchecked = [];
      for (const p of regions.pairs) {
        const body = readAudit(reply.videos.get(p.n) ?? '');
        if (body === null) { unchecked.push(p.video.title || 'the lecture'); continue; }
        const last = p.video.segments.at(-1)?.start || 0;
        const fit = body && fitAdditions(p.raw.body, body, { from: 0, to: last + 60 });
        if (!fit) continue;
        p.raw.body = mergeWriterDetails(p.raw.body, fit).trim();
        p.rich.body = mergeWriterDetails(p.rich.body, fit).trim();
        added += (fit.match(/^### /gm) || []).length;
      }
      if (unchecked.length) {
        const message = `The transcript check gave no verdict for ${unchecked.join(', ')}.`;
        if (strict) throw new Error(message);
        left.push(message);
      } else {
        done.push(added ? `Added missing material under ${added} heading(s).` : 'The transcript was checked: nothing is missing.');
        set({
          auditedAt: Date.now(), coverage: (current.coverage || []).map(c => ({ ...c, unmatched: [], marker: 'no', truncated: false, unlistedVideos: [] })),
          pipeline: { ...current.pipeline, warnings: (current.pipeline?.warnings || []).filter(w => !COVERAGE_WARNING.test(w)) }
        });
      }
    }
    if (want) {
      let placed = 0;
      const name = t => String(t).replace(/\s*\([\d:]+\)\s*$/, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      for (const example of reply.examples) {
        const p = regions.pairs.find(x => x.n === example.video) || regions.pairs[0];
        const topics = topicBlocks(p.raw.body).filter(b => b.head.startsWith('### '));
        const i = topics.findIndex(b => name(b.title) === name(example.heading));
        if (placed >= want || i < 0 || topics[i].text.includes('```visual') || !readVisual(example.json) || !isLive(example.json)) continue;
        const addition = [{ topic: i, text: exampleBlock(example.json) }];
        p.raw.body = appendToTopics(p.raw.body, addition);
        p.rich.body = appendToTopics(p.rich.body, addition);
        placed++;
      }
      if (placed) done.push(`Added ${placed} interactive example(s).`);
      set({ examplesAt: Date.now() });
    }
    const joined = regions.join();
    let { raw, rich } = joined;
    let repaired = 0;
    broken.forEach((x, i) => {
      const next = reply.fixes.get(i + 1);
      if (!next || !keepsFigures(x.text, next) || lintSection(next).problems.length >= lintSection(x.text).problems.length) return;
      if (x.copy === 'rich') { rich = rich.replace(x.text, () => next); repaired++; } else raw = raw.replace(x.text, () => next);
    });
    if (repaired) done.push(`Repaired the maths in ${repaired} section(s).`);
    set({ summary_raw: current.summary_raw != null ? raw : current.summary_raw, summary_markdown: rich });
  });

  // maths the additions themselves broke (or that the text call could not be asked about): one small call, only when needed
  if (todo.has('math') || todo.has('audit') || todo.has('figures')) await step('Maths', async () => {
    const bad = brokenMath(current.summary_markdown).filter(text => !attempted.has(text));
    if (!bad.length) return;
    onProgress('Repairing the maths');
    const text = await ask({ prompt: fixMathBatchPrompt(bad, true), attachments: [fixMathFile(bad)] }, reply => readMathBatch(reply, bad.length).some(Boolean));
    let rich = current.summary_markdown, fixed = 0;
    readMathBatch(text, bad.length).forEach((next, k) => {
      if (next && keepsFigures(bad[k], next) && lintSection(next).problems.length < lintSection(bad[k]).problems.length) { rich = rich.replace(bad[k], () => next.trim()); fixed++; }
    });
    set({ summary_markdown: rich });
    if (fixed) done.push(`Repaired the maths in ${fixed} section(s).`);
  });

  // the clean-up below removes the old "unconfirmed" notices, so what they marked is kept in the list if the reading failed
  if (todo.has('slides') && !patch.pendingSlides) patch.pendingSlides = pendingSlidesOf(result);
  patch.summary_raw = current.summary_raw != null ? cleanNotes(current.summary_raw) : current.summary_raw;
  patch.summary_markdown = cleanNotes(current.summary_markdown);
  if (spent.calls) patch.usage = { ...result.usage, in: (result.usage?.in || 0) + spent.in, out: (result.usage?.out || 0) + spent.out };
  return { patch, done, left, pictures, usage: spent };
}

const keepsFigures = (before, after) => [...before.matchAll(/!\[[^\n]*|\[\[FRAME:\d+\]\]/g)].every(m => after.includes(m[0]));

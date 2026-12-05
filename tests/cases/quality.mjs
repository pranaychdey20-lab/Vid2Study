// Maths that must typeset, steps that count, topic times, and THE CHECKS: one text call, one picture call, by the Checking AI only.
import assert from 'node:assert/strict';
import { renderMarkdown } from './lib/md.js';
import { mathProblems } from './lib/lint.js';
import { cleanNotes, renumberSteps } from './lib/notes-clean.js';
import { repairTopicTimes, readAudit, fitAdditions } from './lib/quality.js';
import { readBlocks, readTextCheck, readPictureCheck, applyFigureVerdicts, groupDemos } from './lib/figure-check.js';
import { savedTranscripts, videoRegions, diagnose, finishNotes } from './lib/note-repair.js';
import { safeCropBox, inkMask } from './lib/crop.js';
import { eligibleRefs, checkRefs, normalizeSettings } from './lib/settings.js';
globalThis.document = { createElement: () => ({ getContext: () => ({}) }) };
globalThis.chrome = { runtime: { getURL: x => x } };
globalThis.fetch = async () => { throw new Error('offline'); };
const { readVerdicts, figureFate, runLocalPipeline } = await import('./lib/local-pipeline.js');

// ---- a list of numbers in maths is not a price: this printed as LaTeX source before
const seen = [];
const math = tex => { seen.push(tex); return '<k>' + tex + '</k>'; };
const html = renderMarkdown('2. Its residuals are $2,-1,-2,-1,2$, whose squares sum to $14$. Its RMSE is $\\sqrt{14/5}\\approx1.6733$.', { math });
assert.deepEqual(seen, ['2,-1,-2,-1,2', '14', '\\sqrt{14/5}\\approx1.6733']);
assert.doesNotMatch(html, /\$/);
assert.match(html, /<ol start="2">/, 'a list that carries on keeps its number');
seen.length = 0;
assert.match(renderMarkdown('It costs $50,000 and later $40 more.', { math }), /\$50,000 and later \$40 more/);
assert.equal(seen.length, 0, 'prices stay text');
renderMarkdown('A stray $ before the words whose squares sum to $x^2$ here.', { math });
assert.deepEqual(seen, ['x^2'], 'a pair holding a sentence is refused');
assert.ok(mathProblems('the value \\frac{1}{2} is left bare').some(p => /outside math/.test(p)));
assert.ok(mathProblems('$x and then the whole rest of it$').some(p => /prose inside math/.test(p)));
assert.deepEqual(mathProblems('Fine: $a_i \\le b$ and $$\\sum_i x_i = 4$$'), []);

// ---- steps count on across equations and notes, and start again after a new label
const steps = '**Derivation.**\n\n1. Square.\n\n$$S=1$$\n\n[note] S is a sum.\n\n1. Differentiate.\n\n$$\ny=2\n$$\n\n1. Solve.\n\n**Worked example.**\n\n1. Start.';
assert.deepEqual(renumberSteps(steps).split('\n').filter(l => /^\d\./.test(l)), ['1. Square.', '2. Differentiate.', '3. Solve.', '1. Start.']);
assert.equal(renumberSteps('```\n1. a\n1. b\n```'), '```\n1. a\n1. b\n```');
assert.equal(cleanNotes('> **On the slide (01:48):** Text of it.\n> *The wording above could not be confirmed letter for letter: OCR. Compare with frame F3.*\n'), '> **On the slide (01:48):** Text of it.\n');

// ---- a combined batch: a heading written on the third video's own clock goes back into the third video
const say = (start, words) => ({ start, end: start + 20, text: words });
const videos = [{ title: 'One', start: 0, end: 600 }, { title: 'Two', start: 600, end: 1200 }];
const segs = [say(0, 'genetic algorithm chromosome crossover mutation fitness'), say(60, 'chromosome population selection fitness'),
  say(300, 'travelling salesman tour distance matrix'), say(660, 'perceptron weights activation threshold neuron'), say(700, 'neuron bias activation sigmoid output')];
const wrong = '### Genes (00:00)\nChromosome crossover mutation fitness population.\n\n### Tours (05:00)\nTravelling salesman tour distance matrix.\n\n### Neurons (01:00)\nPerceptron weights activation threshold neuron bias sigmoid.';
const moved = repairTopicTimes(wrong, videos, segs);
assert.equal(moved.fixed, 1);
assert.match(moved.notes, /### Neurons \(11:00\)/);
assert.equal(repairTopicTimes('### Genes (00:00)\nChromosome.\n\n### Neurons (11:00)\nPerceptron.', videos, segs).fixed, 0, 'right headings are left alone');
assert.equal(readAudit('NOTHING_MISSING'), '');
assert.equal(readAudit('all good'), null);
assert.equal(fitAdditions('### Genes (00:00)\nA.', '### Far away (40:00)\n- invented', { from: 0, to: 600 }), '');

// ---- replies are Markdown cut into blocks: nothing has to be escaped, and LaTeX survives
assert.equal(readBlocks('=== VIDEO 1\nx\n=== END').ended, true);
const t = readTextCheck('=== VIDEO 1\nNOTHING_MISSING\n=== EXAMPLE 1 | Genes\n```visual\n{"type":"gradient_descent","fn":"(x-3)^2"}\n```\n=== FIX 1\n### A\n$\\frac{1}{2}$\n=== END');
assert.equal(t.videos.get(1), 'NOTHING_MISSING');
assert.equal(t.examples[0].heading, 'Genes');
assert.match(t.fixes.get(1), /\\frac\{1\}\{2\}/);
const p = readPictureCheck('=== FIGURE 1 | teacher\n=== FIGURE 2 | text\n$$R = \\begin{bmatrix}1\\end{bmatrix}$$\n=== FIGURE 3 | duplicate 2\n=== FIGURE 4 | demo\n=== SLIDE 1\nNOT ON SLIDE\n=== SLIDE 2\nExact words\n=== END');
assert.deepEqual([...p.figures].map(([n, v]) => [n, v.verdict, v.other]), [[1, 'teacher', null], [2, 'text', null], [3, 'duplicate', 2], [4, 'demo', null]]);
assert.match(p.figures.get(2).text, /bmatrix/);
assert.deepEqual([...p.slides], [[1, null], [2, 'Exact words']]);

// ---- the vision rules: the teacher alone is never a figure, written work is text, a demonstration is a picture
const verdicts = readVerdicts(JSON.stringify({ frames: [
  { id: 'F1', keep: true, kind: 'photo', info: 8, presenter: 'talking', presentation: 'visual' },
  { id: 'F2', keep: false, kind: 'photo', info: 3, presenter: 'demonstrating' },
  { id: 'F3', keep: true, kind: 'formula', info: 7, presentation: 'reproducible' }] }), [{ index: 1 }, { index: 2 }, { index: 3 }], { force: true });
assert.equal(verdicts[1].keep, false);
assert.equal(verdicts[2].keep, true);
assert.equal(figureFate({ kinds: [] }, verdicts[2]), 'picture');
assert.equal(figureFate({ kinds: ['handwriting'] }, verdicts[3]), 'text', 'handwritten working is written out, not screenshotted');
assert.equal(figureFate({ kinds: [] }, { kind: 'photo', presentation: 'reproducible' }), 'picture');

// ---- a crop never cuts through the drawing: the box grows to what it touches, or the whole frame stays
const W = 200, H = 120, rgba = new Uint8ClampedArray(W * H * 4).fill(255);
const dot = (x, y) => rgba.set([0, 0, 0, 255], (y * W + x) * 4);
for (let x = 40; x < 120; x++) if (x % 5 < 3) dot(x, 60); // a dashed line
for (let x = 170; x < 190; x++) dot(x, 110); // a footer far away
const grown = safeCropBox(inkMask(rgba, W, H), W, H, { x: 0.15, y: 0.3, w: 0.2, h: 0.35 });
assert.ok(grown.x + grown.w >= 0.59, 'the dashed line is whole');
assert.ok(grown.x + grown.w < 0.75 && grown.y + grown.h < 0.8, 'the footer is not dragged in');
for (let x = 2; x < 198; x++) dot(x, 60);
for (let y = 2; y < 118; y++) dot(100, y);
assert.equal(safeCropBox(inkMask(rgba, W, H), W, H, { x: 0.3, y: 0.3, w: 0.2, h: 0.35 }), null);

// ---- figure verdicts on saved notes: both copies, the frame list, and a clip out of the demonstration
const figure = (n, index, text) => `![Figure ${n}: ${text}](images/figure-${index}.png)\n*FIG ${n} · 00:0${n} — ${text}*`;
const record = ['00:00–10:00 — One', '10:00–20:00 — Two', '', 'TRANSCRIPT', '[00:00] genetic chromosome', '[11:00] perceptron weights', '[11:28] now watch the robot move', '', 'FRAME OCR', 'F1 (00:10)', 'x'].join('\n');
const frames = [1, 2, 3, 4, 5, 6].map(n => ({ index: n, figure: n, filename: `figure-${n}.png`, timestamp_seconds: n < 4 ? n : 70 + n * 5, sourceVideo: n < 4 ? 'One' : 'Two' }));
const shots = [figure(1, 1, 'teacher'), figure(2, 2, 'matrix'), figure(3, 3, 'arm drawing'), figure(4, 4, 'demo a'), figure(5, 5, 'demo b'), figure(6, 6, 'demo c')];
const doc = body => `# T\n\n## Overview\n\no\n\n## Detailed notes\n\n## Chapter: Search\n\n#### Video: One\n\n### Genes (00:00)\nChromosomes.\n\n${body[0]}\n\n${body[1]}\n\n${body[2]}\n\n#### Video: Two\n\n### Neurons (01:00)\nWeights.\n\n${body.slice(3).join('\n\n')}\n\n## References\n\nr`;
const base = { summary_markdown: doc(shots), summary_raw: doc([1, 2, 3, 4, 5, 6].map(n => `[[FRAME:${n}]]`)), frames, sourceRecord: record, technical: true, pipeline: { warnings: ['Coverage could not be confirmed for: Two'] }, coverage: [{ unmatched: [{ video: 'Two', at: '11:00', item: 'bias term' }] }] };
const saved = savedTranscripts(record);
assert.deepEqual(saved.map(v => [v.title, v.segments.length]), [['One', 1], ['Two', 2]]);
assert.deepEqual(videoRegions('## Chapter: Search\n\n#### Video: One\n\nx\n\n#### Video: Two\n\ny', ['One', 'Two']).map(r => r.video), ['One', 'Two']);
assert.equal(groupDemos([{ t: 1, video: 'A' }, { t: 50, video: 'A' }, { t: 500, video: 'A' }, { t: 510, video: 'B' }]).length, 3);
const judged = applyFigureVerdicts(base, readPictureCheck('=== FIGURE 1 | teacher\n=== FIGURE 2 | text\n$$R = 1$$\n=== FIGURE 3 | keep\n=== FIGURE 4 | demo\n=== FIGURE 5 | demo\n=== FIGURE 6 | demo\n=== END').figures, { transcripts: saved });
assert.deepEqual([judged.report.removed, judged.report.texted, judged.report.clips], [1, 1, 1]);
for (const copy of [judged.summary_markdown, judged.summary_raw]) {
  assert.match(copy, /\$\$R = 1\$\$/);
  assert.match(copy, /```clip\n\{[\s\S]*now watch the robot move/);
}
assert.match(judged.summary_markdown, /!\[Figure 1: arm drawing\]/, 'figures are renumbered');
assert.doesNotMatch(judged.summary_markdown, /figure-1\.png|figure-2\.png/);
assert.deepEqual(judged.frames.map(f => [f.filename, f.figure, f.type || '']).sort(), [['figure-3.png', 1, ''], ['figure-4.png', null, 'clip'], ['figure-5.png', null, 'clip'], ['figure-6.png', null, 'clip']]);
const clip = /```clip\n(.*)\n```/.exec(judged.summary_markdown)[0];
const live = renderMarkdown(clip, { imageSrc: s => 'data:x/' + s });
assert.match(live, /data-clip[\s\S]*data:x\/images\/figure-4\.png/);
assert.doesNotMatch(renderMarkdown(clip, { interactive: false }), /data-clip/, 'print gets the still strip');
assert.equal(applyFigureVerdicts(base, new Map([[2, { verdict: 'text', text: '' }]]), {}).report.texted, 0, 'a doubtful answer keeps the picture');

// ---- the Checking AI, then the Cheap AI pool: never the Strong AI
const settings = normalizeSettings({ providers: [{ id: 'c', type: 'claudecli', name: 'C', apiKey: 'k', baseUrl: 'x' }, { id: 'o', type: 'openai', name: 'O', apiKey: 'k', baseUrl: 'y' }],
  check: { provider: 'o', model: 'checker' }, cheap: { provider: 'c', model: 'haiku' }, strong: { provider: 'o', model: 'big' } });
assert.deepEqual(checkRefs(settings).map(r => r.model), ['checker', 'haiku']);
assert.deepEqual(eligibleRefs(settings, 'strong').map(r => r.model), ['big', 'haiku'], 'the writer\'s own follow-up may use any model');

// ---- "Finish with AI": ONE picture call and ONE text call, data as files, cut replies continued
{
  assert.deepEqual(diagnose(base, settings).map(i => i.id), ['figures', 'audit', 'examples']);
  const asked = [];
  const out = await finishNotes({
    result: base, settings, loadImage: async () => ({ mime: 'image/jpeg', b64: 'x' }),
    capture: async (video, times) => { assert.equal(video, 'Two'); return times.slice(0, 3).map(t => ({ t, blob: {} })); },
    ai: async (provider, model, o) => {
      const task = /\[TASK:(\w+)\]/.exec(o.prompt)[1];
      asked.push({ task, model, files: (o.attachments || []).map(a => a.name), all: (o.attachments || []).map(a => a.text).join('\n'), images: o.images?.length || 0, history: o.history?.length || 0 });
      if (task === 'FIGCHECK') return { text: '=== FIGURE 1 | teacher\n=== FIGURE 2 | keep\n=== FIGURE 3 | keep\n=== FIGURE 4 | demo\n=== FIGURE 5 | demo\n=== FIGURE 6 | demo\n=== END' };
      if (task === 'AUDIT') return { text: '=== VIDEO 1\nNOTHING_MISSING\n=== VIDEO 2\n### Neurons (01:00)\n- The bias term shi', truncated: true };
      return { text: 'fts the threshold.\n=== EXAMPLE 2 | Neurons\n```visual\n{"type":"neuron","inputs":[1],"weights":[0.5]}\n```\n=== END' };
    }
  });
  assert.deepEqual(asked.map(a => a.task), ['FIGCHECK', 'AUDIT', 'CHECK_CONTINUE']);
  assert.ok(asked.every(a => a.model === 'checker'));
  assert.equal(asked[0].images, 6, 'every figure in one call');
  assert.deepEqual(asked[1].files, ['transcript.txt', 'notes.md']);
  assert.match(asked[1].all, /=== VIDEO 1: One[\s\S]*genetic chromosome[\s\S]*=== VIDEO 2: Two[\s\S]*now watch the robot move/, 'the whole transcript, in one file');
  assert.ok(asked[2].history === 2);
  assert.deepEqual(out.left, []);
  for (const copy of [out.patch.summary_raw, out.patch.summary_markdown]) {
    assert.match(copy, /#### Video: Two[\s\S]*bias term shifts the threshold\.[\s\S]*"type":"neuron"[\s\S]*## References/);
    assert.match(copy, /```clip/);
  }
  assert.equal(out.pictures.length, 3, 'the in-between stills of the demonstration are saved');
  assert.deepEqual(out.patch.coverage[0].unmatched, []);
  assert.deepEqual(out.patch.pipeline.warnings, []);
  assert.ok(out.patch.figureReviewedAt && out.patch.auditedAt && out.patch.examplesAt);
  assert.deepEqual(diagnose({ ...base, ...out.patch }, settings), [], 'nothing is left');
}

// ---- unconfirmed slide quotes travel in the same picture call
{
  const notice = '> **On the slide (01:48):** Wrong words.\n> *The wording above could not be confirmed letter for letter: OCR. Compare with [Figure](#fig:figure-3.png).*';
  const old = { ...base, figureReviewedAt: 1, auditedAt: 1, examplesAt: 1, coverage: [], pipeline: {}, summary_markdown: base.summary_markdown.replace('Weights.', 'Weights.\n\n' + notice), summary_raw: base.summary_raw.replace('Weights.', 'Weights.\n\n' + notice) };
  const asked = [];
  const out = await finishNotes({ result: old, settings, loadImage: async () => ({ mime: 'image/jpeg', b64: 'x' }),
    ai: async (provider, model, o) => { asked.push(model); if (model === 'checker') throw Object.assign(new Error("You've hit your 5-hour limit"), { status: 502 }); return { text: '=== SLIDE 1\nRight words.\n=== END' }; } });
  assert.deepEqual(asked, ['checker', 'haiku'], 'the next cheap model takes over');
  assert.match(out.patch.summary_markdown, /Slide quote:\*\* “Right words\.”/);
  assert.doesNotMatch(out.patch.summary_markdown, /could not be confirmed|Wrong words/);
}

// ---- the pipeline: one transcript call for a very long lecture; when every checking model fails the job pauses, then resumes
const { getResult } = await import('./lib/db.js');
const { calls, failures } = await import('./lib/llm.js');
const transcript = Array.from({ length: 1800 }, (_, i) => { const at = i * 20; return `[${Math.floor(at / 3600)}:${String(Math.floor(at / 60) % 60).padStart(2, '0')}:${String(at % 60).padStart(2, '0')}] word ${i} blah blah`; }).join('\n');
const run = (key) => runLocalPipeline({ mode: 'text', key, title: 'T', course: 'C', settings: { ...settings, practiceQuestions: false }, transcript, signal: new AbortController().signal, onProgress() {} });
calls.length = 0;
await run('q1');
const audits = calls.filter(c => c.task === 'AUDIT');
assert.equal(audits.length, 1, 'ten hours, one call');
assert.equal(audits[0].model, 'checker');
assert.match(audits[0].attached, /word 0 blah[\s\S]*word 1799 blah/, 'all of it, as a file');
assert.ok(!audits[0].prompt.includes('word 1799'), 'not in the prompt');
assert.equal(calls.filter(c => c.task === 'COVERAGE').length, 0);
failures.push({ task: 'AUDIT', status: 500, message: 'down' });
calls.length = 0;
await assert.rejects(run('q2'), error => error.name === 'StageError' && error.info.stage === 'coverage' && error.info.slot === 'check', 'never silently unchecked');
assert.ok(!calls.some(c => c.task === 'AUDIT' && c.model === 'big'), 'the Strong AI is not used for checks');
failures.splice(0);
calls.length = 0;
await run('q2');
assert.deepEqual(calls.map(c => c.task).filter(x => x === 'WRITE'), [], 'resuming keeps the written notes');
assert.ok((await getResult('q2')).auditedAt);
// ---- the Claude CLI gets a long file in parts it can read whole, with nothing lost
const { inParts } = await import('./bridge/bundle.mjs');
const long = Array.from({ length: 9000 }, (_, i) => 'line ' + i + ' of a very long transcript').join('\n');
const parts = inParts('data/transcript.md', long);
assert.ok(parts.length > 3 && parts.every(([, text]) => text.length <= 60001));
assert.equal(parts[0][0], 'data/transcript-part01.md');
assert.equal(parts.map(([, text]) => text).join('').trimEnd(), long);
// ---- an answer written as several files comes back as one, in number order
const { writeBundle, readNotes } = await import('./bridge/bundle.mjs');
const { writeFileSync } = await import('node:fs');
const { join } = await import('node:path');
const bundle = writeBundle({ attachments: [{ name: 'notes.md', text: 'x' }] });
try {
  for (const [name, text] of [['notes-10.md', '=== END'], ['notes.md', '=== VIDEO 1'], ['notes-02.md', 'NOTHING_MISSING\n']]) writeFileSync(join(bundle.dir, name), text);
  assert.equal(readNotes(bundle), '=== VIDEO 1\nNOTHING_MISSING\n=== END');
} finally { bundle.cleanup(); }
console.log('quality ok');

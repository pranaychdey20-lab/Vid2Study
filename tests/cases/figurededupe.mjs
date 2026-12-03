import assert from 'node:assert/strict';
import { describeGrid, compareGrids, groupRepeats, applyFigureGroups, resolveFrameRefs, resolveFigureLinks, relocateFigures, cleanCaption, cleanWriterMarkers, cleanSlideCallouts, showMentionedFrames } from './lib/figure-dedupe.js';

// 320 x 180 white slides with dark rectangles (the "ink")
const W = 320, H = 180;
const slide = (rects, value = 20) => {
  const g = new Uint8Array(W * H).fill(250);
  for (const [x, y, w, h, v = value] of rects) for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) g[j * W + i] = v;
  return describeGrid(g);
};
const picture = [[40, 30, 140, 100, 60], [60, 50, 30, 30, 200], [200, 40, 80, 8], [200, 60, 70, 8]];
const plain = slide(picture);
const annotated = slide([...picture, [230, 120, 60, 6], [230, 135, 50, 6], [235, 150, 40, 6]]); // handwriting in the blank right side
const head = slide([...picture, [276, 130, 40, 50, 90]]); // a presenter box in the corner
const headMoved = slide([...picture, [278, 131, 40, 49, 90]]);
const other = slide([[40, 30, 140, 100, 120], [100, 70, 40, 40, 10], [200, 40, 80, 8], [200, 60, 70, 8]]); // another picture, same layout

assert.equal(compareGrids(plain, annotated).relation, 'b-more', 'handwriting added on a blank part = the same slide with more on it');
assert.equal(compareGrids(annotated, plain).relation, 'a-more');
assert.equal(compareGrids(head, headMoved).relation, 'same', 'a presenter who moved a little does not make a new slide');
assert.equal(compareGrids(plain, other).relation, null, 'another picture in the same place is a different slide');

const groups = groupRepeats([{ id: 'a', grid: plain, t: 10 }, { id: 'b', grid: annotated, t: 40, crop: { x: 0.1, y: 0.1, w: 0.5, h: 0.65 } }, { id: 'c', grid: other, t: 50 }]);
assert.equal(groups.length, 1);
assert.equal(groups[0].keep.id, 'b', 'the copy with the most ink is kept');
assert.equal(groups[0].uncrop, true, 'handwriting outside the crop box: shown whole');

// rewriting the saved notes
const fig = (n, file, cap) => `![Figure ${n}: Slide at 00:0${n}](images/${file})\n*FIG ${n} · 00:0${n} — ${cap}*`;
const md = ['# T', '## Detailed notes', '### One (00:00)', 'Text one.', fig(1, 'a.png', 'Plain slide.'), fig(2, 'x.png', 'Another.'),
  fig(3, 'b.png', 'Annotated slide (duplicate of F113).'), '### Two (01:00)', 'Text two.', fig(4, 'b.png', 'Annotated again.')].join('\n\n');
const result = { summary_markdown: md, summary_raw: '[[FRAME:1]]\n[[FRAME:2]]\n[[FRAME:3]]',
  frames: [{ index: 1, figure: 1, filename: 'a.png' }, { index: 2, figure: 2, filename: 'x.png' }, { index: 3, figure: 3, filename: 'b.png', crop: { x: 0, y: 0, w: 1, h: 1 } }] };
const { result: out } = applyFigureGroups(result, [{ keep: 'b.png', members: ['a.png', 'b.png'], uncrop: true }]);
assert.match(out.summary_markdown, /!\[Figure 1:[^\n]*\(images\/b\.png\)/, 'the kept picture takes the first place');
assert.match(out.summary_markdown, /!\[Figure 2:[^\n]*\(images\/x\.png\)/, 'renumbered in reading order');
assert.equal((out.summary_markdown.match(/images\/b\.png/g) || []).length, 1, 'shown once');
assert.match(out.summary_markdown, /### Two[\s\S]*Same picture as \[Figure\]\(#fig:b\.png\)/, 'another topic links to it');
assert.doesNotMatch(out.summary_markdown, /F113/, 'no frame ids in captions');
assert.deepEqual(out.frames.map(f => f.filename), ['b.png', 'x.png']);
assert.equal(out.frames[0].crop, undefined, 'uncropped');
assert.equal(out.summary_raw.match(/\[\[FRAME:\d+\]\]/g).join(' '), '[[FRAME:3]] [[FRAME:2]]');
assert.match(resolveFigureLinks(out.summary_markdown), /Same picture as \[Figure 1\]\(#fig-1\)/);

// frame ids in the text
const refs = resolveFrameRefs('The system in F107 moves. F112 contrasts two joints (F12, F14). An F1 score stays. `F99` too.\n```\nF55\n```',
  n => (n === 107 ? { file: 'p.png' } : n === 12 ? { time: '03:10' } : null));
assert.match(refs, /system in \[Figure\]\(#fig:p\.png\) moves/);
assert.match(refs, /The slide contrasts two joints\./, 'an unknown id at a sentence start becomes "The slide"');
assert.match(refs, /F1 score stays/);
assert.match(refs, /`F99`/);
assert.match(refs, /\nF55\n/);
assert.equal(cleanCaption('Identical view to F30 with handwritten notes.'), 'The same slide, handwritten notes.');

// a figure in the wrong topic moves to the topic its caption is about
const wrong = ['## Detailed notes', '### Surgery robots (10:00)', 'The surgeon uses trocars and graspers for minimally invasive surgery.',
  '![Figure 1: Photo](images/legs.png)\n*FIG 1 · 14:36 — Photographs of legged mobile robots and a stationary articulated arm.*',
  '### Fixed and mobile robots (14:00)', 'A fixed robot is stationary. Mobile robots move on wheels or legs; legged robots walk. An articulated arm has revolute joints.', 'Other text.',
  ...Array.from({ length: 12 }, (_, i) => `### Topic ${i} (2${i}:00)\n\nGears number ${i} mesh with pinion teeth and racks; torque ratio ${i} follows the radius.`)].join('\n\n');
const re = relocateFigures(wrong);
assert.equal(re.moved.length, 1);
assert.match(re.md, /### Fixed and mobile robots[\s\S]*legged robots walk[\s\S]*images\/legs\.png[\s\S]*Other text/);
assert.equal(relocateFigures(re.md).moved.length, 0, 'stable');
// the writer's bookkeeping never reaches the reader, nor a heading left empty by it
const leaked = ['## Detailed notes', '### A (00:00)', 'Text.', '#### Video: B', '### B (01:00)', 'More.', '## Beyond the Lecture', '### Intro — sources',
  '<!--REDUNDANT F6,F10-->', '### Intro — sources', '<!--REDUNDANT F7-->', '## References', '- Book', '```\n<!--NEEDS x-->\n```'].join('\n\n');
const cleaned = cleanWriterMarkers(leaked);
assert.doesNotMatch(cleaned, /REDUNDANT|Beyond the Lecture|sources/);
assert.match(cleaned, /#### Video: B\n\n### B/);
assert.match(cleaned, /## References/);
assert.match(cleaned, /<!--NEEDS x-->/, 'code blocks are left alone');
// app messages the reader cannot act on become plain slide text; lone ones go; slide box glyphs become bullets
{
  const md = ['> **Watch Out:** Verify the formal wording against the slide.', '> Today\'s Robots', '> □ Are not creative or innovative.', '', 'Text.', '',
    '> **Watch Out:** Verify the formal wording against frame F14.', '', '> **Watch Out:** The slide at 01:00 was read as: Forget not. Check the original slide for exact wording.'].join('\n');
  const c = cleanSlideCallouts(md);
  assert.match(c, /^> \*\*On the slide:\*\*\n> Today's Robots\n> - Are not creative/);
  assert.doesNotMatch(c, /Verify the formal wording/);
  assert.match(c, /> \*\*Quote:\*\* Forget not\. \*\(Read from the slide at 01:00/);
}
// a frame named in the text is shown after its paragraph; one already placed or without a picture is not
{
  const md = 'The system in F107 moves.\nSecond line.\n\n[[FRAME:12]]\n\nSee F12 and F1 score. `F99`\n\nEnd.';
  const out = showMentionedFrames(md, n => n !== 99);
  assert.match(out, /Second line\.\n\n\[\[FRAME:107\]\]\n\n/);
  assert.equal((out.match(/\[\[FRAME:12\]\]/g) || []).length, 1);
  assert.doesNotMatch(out, /FRAME:1\]|FRAME:99/);
}
console.log('figure dedupe ok');

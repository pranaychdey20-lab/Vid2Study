import assert from 'node:assert/strict';
globalThis.document = { createElement: () => ({ getContext: () => ({}) }) };
globalThis.chrome = { runtime: { getURL: (p) => p } };
const { figureFate, readFigureBox, textOnlyFrame, readVerdicts } = await import('./lib/local-pipeline.js');

// THE FIGURE RULE: only what the notes cannot rebuild stays a picture
const frame = (o = {}) => ({ kinds: [], ...o });
assert.equal(figureFate(frame(), undefined), 'unknown', 'no verdict (vision off): the old rules decide');
assert.equal(figureFate(frame({ kinds: ['diagram'] }), { kind: 'diagram', presentation: 'reproducible' }), 'text', 'a flow chart of boxes and arrows is redrawn');
assert.equal(figureFate(frame(), { kind: 'slide', presentation: 'reproducible' }), 'text');
assert.equal(figureFate(frame(), { kind: 'formula', presentation: '' }), 'text', 'an equation slide with no drawing is text');
assert.equal(figureFate(frame({ kinds: ['formula', 'diagram'] }), { kind: 'formula', presentation: '' }), 'unknown');
assert.equal(figureFate(frame(), { kind: 'photo', presentation: 'reproducible' }), 'picture', 'a photograph is never rebuilt');
assert.equal(figureFate(frame(), { kind: 'chart', presentation: 'visual' }), 'picture', 'a real data plot stays');
assert.equal(figureFate(frame(), { kind: 'diagram', presentation: 'visual' }), 'picture');
assert.equal(figureFate(frame(), { kind: 'diagram', presentation: 'source_example' }), 'picture');

// a text-only frame keeps its picture when the notes do not contain its equations (nothing is lost)
const slide = frame({ fate: 'text', equations: ['x - \\bar{x}'] });
assert.equal(textOnlyFrame(slide, '### A\nThe mean is removed: $$x - \\bar{x}$$'), true);
assert.equal(textOnlyFrame(slide, '### A\nNo formula here.'), false);
assert.equal(textOnlyFrame(frame({ fate: 'text' }), 'any'), true);
assert.equal(textOnlyFrame(frame({ fate: 'picture' }), 'any'), false);

// the vision model's crop box
assert.deepEqual(readFigureBox(null), null);
assert.equal(readFigureBox([0, 0, 1, 1]), null, 'the whole frame: nothing to crop');
const box = readFigureBox([0.3, 0.6, 0.7, 0.95]);
assert.ok(box && box.x < 0.3 && box.y < 0.6 && box.x + box.w > 0.7 && box.y + box.h <= 1);
const pct = readFigureBox([30, 60, 70, 95]);
assert.ok(Math.abs(pct.x - box.x) < 1e-9, 'percentages are read like fractions');
assert.equal(readFigureBox([0.5, 0.5, 0.52, 0.9]), null, 'a sliver is not a picture');

// verdicts carry the box and the presentation
const v = readVerdicts(JSON.stringify({ frames: [{ id: 'F3', keep: true, kind: 'photo', info: 7, presentation: 'visual', figure_box: [0.3, 0.55, 0.7, 0.95], caption: 'road' }] }), [{ index: 3 }], { force: true });
assert.equal(v[3].presentation, 'visual');
assert.ok(v[3].figureBox && v[3].figureBox.w > 0.39);
console.log('figure rule ok');

// table verification: a table frame whose picture is dropped is attached for the strong model to check
{
  const { isTableText, MAX_VERIFY } = await import('./lib/local-pipeline.js');
  const { writePrompt } = await import('./lib/prompts.js');
  assert.equal(isTableText({ fate: 'text', tag: 'table', kinds: [] }), true);
  assert.equal(isTableText({ fate: 'text', tag: 'slide', kinds: ['table'] }), true);
  assert.equal(isTableText({ fate: 'picture', tag: 'table', kinds: [] }), false, 'a table that stays a picture needs no check');
  assert.equal(isTableText({ fate: 'text', tag: 'formula', kinds: [] }), false);
  assert.ok(MAX_VERIFY >= 1);
  const base = { body: 'x', title: 'T', course: 'C', detail: 'standard', full: true, part: 1, parts: 1, code: {}, frameIds: '', pictures: [{ id: 7, time: '24:36' }, { id: 9, time: '25:00' }] };
  const p = writePrompt({ ...base, verify: [7] });
  assert.match(p, /VERIFY TABLES \(strict\): Image 1 = F7 at 24:36 is a table frame attached ONLY[\s\S]*PICTURE as the authority[\s\S]*Never write a \[\[FRAME\]\] marker/);
  assert.doesNotMatch(p, /Image 2 = F9[^.]*table frame/, 'only the verify frames are named');
  assert.doesNotMatch(writePrompt({ ...base, verify: [] }), /VERIFY TABLES/);
}

// picture limits: none in bundle mode (files in a folder), the provider's limit otherwise
{
  const { writerPicCap, pickPictures } = await import('./lib/local-pipeline.js');
  const S = { writerImages: 10, bundleFiles: true };
  assert.equal(writerPicCap(S, { type: 'claudecli' }, true), Infinity);
  assert.equal(writerPicCap({ ...S, bundleFiles: false }, { type: 'claudecli' }, true), 10, 'bundle off: the normal limit');
  assert.equal(writerPicCap(S, { type: 'claudecli' }, false), 10, 'no attachments: no bundle');
  assert.equal(writerPicCap(S, { type: 'gemini' }, true), 10);
  assert.equal(writerPicCap({ writerImages: 30, bundleFiles: true }, { type: 'openai' }, true), 20);
  assert.equal(writerPicCap(S, { type: 'geminiweb' }, true), 9);
  assert.equal(writerPicCap({ writerImages: 0, bundleFiles: true }, { type: 'claudecli' }, true), 0, 'pictures off stays off');
  const frames = Array.from({ length: 30 }, (_, i) => ({ index: i, t: i, filename: 'f' + i, priority: i }));
  assert.equal(pickPictures(frames, Infinity).length, 30, 'every picture frame goes when there is no cap');
}

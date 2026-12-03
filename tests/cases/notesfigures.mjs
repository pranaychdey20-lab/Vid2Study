import assert from 'node:assert/strict';
import { parseEditScript, checkOp, parseSections } from './lib/notes-edit.js';
import { figureList, modelView, applyEdits } from './lib/notes-figures.js';
import { readSourceRecord, sourcesFile, figuresToShow } from './lib/assistant-context.js';

const fig = (n, file, t, cap) => `![Figure ${n}: Slide at ${t}](images/${file})\n*FIG ${n} · ${t} — ${cap}*`;
const rich = `# Robots

## Detailed notes

### Gears (03:00)

Gears pass motion between shafts.

${fig(1, 'a.png', '03:10', 'Spur gears')}

More about gears.

${fig(2, 'b.png', '03:20', 'Spur gears with handwriting')}

### Joints (05:00)

A revolute joint turns.

\`\`\`visual
{"type":"flowchart","title":"Joint chain","nodes":[{"id":"a","label":"Base"},{"id":"b","label":"Tool"}],"edges":[["a","b"]]}
\`\`\`

${fig(3, 'c.png', '05:10', 'Joint types')}
`;
const raw = rich.replace(/!\[Figure \d+:[^\n]*\]\(images\/(\w)\.png\)\n\*FIG[^\n]*/g, (_, f) => `[[FRAME:${{ a: 11, b: 12, c: 13 }[f]}]]`);
const result = { key: 'k', title: 'Robots', summary_markdown: rich, summary_raw: raw,
  frames: [{ index: 11, figure: 1, filename: 'a.png', crop: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 } }, { index: 12, figure: 2, filename: 'b.png' }, { index: 13, figure: 3, filename: 'c.png' }] };

// ---- the figure list and what the model sees
const figures = figureList(result);
assert.deepEqual(figures.map(f => [f.n, f.file, f.index, f.section]), [[1, 'a.png', 11, 1], [2, 'b.png', 12, 1], [3, 'c.png', 13, 2]]);
assert.equal(figures[0].cropped, true);
const view = modelView(result, figures);
assert.ok(view.includes('[[FIGURE:2]]') && !view.includes('[[FRAME:'), 'the model sees reader numbers only');
const { sections } = parseSections(view);

// ---- parsing and checking the new ops
const script = parseEditScript(`@@ figure link 1 | 2
@@ figure caption 3
Revolute and prismatic joint symbols.
@@ figure crop 1 | off
@@ delete S2 | A revolute joint
@@ replace S2 | visual: Joint chain
\`\`\`visual
{"type":"flowchart","title":"Joint chain","nodes":[{"id":"a","label":"Fixed base"},{"id":"b","label":"Tool"}],"edges":[["a","b"]]}
\`\`\`
@@ look
{"mode":"dark"}
@@ end`);
assert.equal(script.complete, true);
assert.deepEqual(script.ops.map(o => o.op + (o.action ? ':' + o.action : '')), ['figure:link', 'figure:caption', 'figure:crop', 'delete', 'replace', 'look']);
const checked = script.ops.map(op => checkOp(op, sections, { figures }));
assert.ok(checked.every(c => c.ok), JSON.stringify(checked.filter(c => !c.ok)));
assert.equal(checkOp({ op: 'figure', action: 'remove', fig: 9, arg: '', content: '' }, sections, { figures }).ok, false, 'no Figure 9');
assert.equal(checkOp({ op: 'figure', action: 'link', fig: 1, arg: '1', content: '' }, sections, { figures }).ok, false, 'a figure cannot repeat itself');
assert.equal(checkOp({ op: 'append', n: 1, arg: '', content: 'See [[FIGURE:2]]' }, sections, { figures }).ok, false, 'placeholders only in rewrite / replace');

// ---- applying: both copies and the figure list stay in step
const ops = checked.map(c => c.op).filter(op => op.op !== 'look');
const next = applyEdits(result, ops);
assert.ok(!next.summary_markdown.includes('images/a.png)'), 'figure 1 replaced by a link');
assert.ok(next.summary_markdown.includes('*Same picture as [Figure](#fig:b.png).*'));
assert.ok(!next.summary_raw.includes('[[FRAME:11]]'));
assert.ok(next.summary_markdown.includes('![Figure 1: Slide at 03:20](images/b.png)'), 'renumbered in reading order');
assert.ok(next.summary_markdown.includes('*FIG 2 · 05:10 — Revolute and prismatic joint symbols.*'), 'caption changed');
assert.ok(!/A revolute joint turns/.test(next.summary_markdown) && !/A revolute joint turns/.test(next.summary_raw), 'deleted in both copies');
assert.ok(next.summary_markdown.includes('"label":"Fixed base"') && next.summary_raw.includes('"label":"Fixed base"'), 'visual found by its title');
assert.deepEqual(next.frames.map(f => [f.filename, f.figure]), [['b.png', 1], ['c.png', 2]]);

// crop off keeps the box for "on"
const cropped = applyEdits(result, [checkOp({ op: 'figure', action: 'crop', fig: 1, arg: 'off', content: '' }, sections, { figures }).op]);
assert.ok(!cropped.frames[0].crop && cropped.frames[0].cropOff);
assert.ok(applyEdits({ ...result, frames: cropped.frames }, [checkOp({ op: 'figure', action: 'crop', fig: 1, arg: 'on', content: '' }, sections, { figures }).op]).frames[0].crop);

// ---- rewrite keeps every figure of the section, and places named ones
const rw = checkOp({ op: 'rewrite', n: 1, arg: '', content: '- Gears pass motion between shafts.\n\n[[FIGURE:2]]\n\n- More about gears.' }, sections, { figures });
assert.ok(rw.ok, rw.error);
const rewritten = applyEdits(result, [rw.op]);
const s1 = parseSections(rewritten.summary_markdown).sections[0].body;
assert.ok(s1.indexOf('images/b.png') < s1.indexOf('More about gears'), 'figure 2 placed where the rewrite put it');
assert.ok(s1.includes('images/a.png'), 'figure 1 (not named) kept at the end');
assert.equal((rewritten.summary_markdown.match(/images\/b\.png/g) || []).length, 1, 'never shown twice');
assert.ok(parseSections(rewritten.summary_raw).sections[0].body.includes('[[FRAME:12]]'));

// moving a figure to another section
const mv = checkOp({ op: 'figure', action: 'move', fig: 3, arg: 'S1 | More about gears', content: '' }, sections, { figures });
assert.ok(mv.ok, mv.error);
const moved = applyEdits(result, [mv.op]);
const ms = parseSections(moved.summary_markdown).sections;
assert.ok(ms[0].body.includes('images/c.png') && !ms[1].body.includes('images/c.png'));
assert.ok(parseSections(moved.summary_raw).sections[0].body.includes('[[FRAME:13]]'));

// ---- lecture sources: transcript, slide text, processing log, figure list
const record = 'TRANSCRIPT\n[03:05] gears transmit motion between parallel shafts\n[05:02] a revolute joint rotates about one axis\n[09:00] unrelated chatter\n\nFRAME OCR\nF11 (03:10)\nSpur Gear\nHelical Gear\nF13 (05:10)\nRevolute pair R';
const parsed = readSourceRecord(record);
assert.equal(parsed.transcript.length, 3);
assert.equal(parsed.ocr.length, 2);
assert.equal(parsed.ocr[0].text, 'Spur Gear Helical Gear');
const picked = [{ section: sections[0] }];
const file = sourcesFile({ result: { ...result, sourceRecord: record, processLog: '## Slides\n03:10 — OCR' }, figures, picked, sections, request: 'how do gears work', edit: true });
assert.ok(file.includes('Figure 3 · S2'), 'figure list');
assert.ok(file.includes('[03:05] gears transmit motion'), 'matching transcript line');
assert.ok(!file.includes('[05:02]'), 'speech of another section stays out');
assert.ok(!file.includes('unrelated chatter'), 'only what the request needs');
assert.ok(file.includes('Spur Gear Helical Gear') && file.includes('PROCESSING LOG'));
const byFrame = sourcesFile({ result: { sourceRecord: record }, figures: [], picked, sections, request: 'find a photo like F13' });
assert.ok(byFrame.includes('F13 [05:10] Revolute pair R'), 'retrieve explicitly referenced slide OCR outside the section time window');
assert.equal(sourcesFile({ result: { title: 'x' }, figures: [], request: 'hi' }), '');

// which figure pictures go along
assert.deepEqual(figuresToShow(figures, 'is figure 2 the same as figure 3?', picked).list.map(f => f.n), [2, 3]);
assert.equal(figuresToShow(figures, 'remove redundant figures across the whole lecture', picked).small, true);
assert.deepEqual(figuresToShow(figures, 'explain this', picked).list, []);
assert.deepEqual(figuresToShow(figures, 'add an example', picked, { edit: true }).list.map(f => f.n), [1, 2]);
console.log('notes figures + assistant context ok');

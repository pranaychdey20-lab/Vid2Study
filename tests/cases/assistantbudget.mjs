import assert from 'node:assert/strict';
import { wantsVisual, aboutFigures, wantsSources, historyCommand, recentTurns, textOnlyPass } from './lib/assistant-budget.js';
import { sourcesFile } from './lib/assistant-context.js';
import { notesFile, parseSections } from './lib/notes-edit.js';
import { readPlan } from './lib/image-search.js';

assert.equal(historyCommand('undo the change'), 'undo');
assert.equal(historyCommand('Undo.'), 'undo');
assert.equal(historyCommand('please revert that'), 'undo');
assert.equal(historyCommand('redo'), 'redo');
assert.equal(historyCommand('undo the change in section 3 and rewrite it'), null, 'a longer request still goes to the AI');
assert.equal(wantsVisual('show me an interactive diagram of the arm'), true);
assert.equal(wantsVisual('what is a revolute joint?'), false);
assert.equal(aboutFigures('which figure shows the gripper?'), true);
assert.equal(aboutFigures('explain backlash simply'), false);
assert.equal(wantsSources('what exactly did the teacher say about DOF?'), true);
assert.equal(wantsSources('explain DOF'), false);
assert.ok(recentTurns(Array.from({ length: 9 }, (_, i) => ({ q: 'q' + i + 'x'.repeat(900), a: 'a'.repeat(2000) }))).length < 3 * 900, 'three short turns');

const md = '### A (00:00)\n\nAbout gears and teeth.\n\n### B (01:00)\n\nAbout joints.';
const { sections } = parseSections(md);
const picked = [{ section: sections[1], text: sections[1].body }];
assert.doesNotMatch(notesFile(sections, picked, 'T', { outline: 'none' }), /S1 A/, 'no outline for a section in view');
assert.match(notesFile(sections, picked, 'T', { outline: 'compact' }), /S1 A\nS2 B/);
assert.match(notesFile(sections, picked, 'T'), /About gears/, 'the full outline keeps first sentences');

const result = { title: 'T', processLog: 'log line', sourceRecord: 'TRANSCRIPT\n[00:10] joints turn\n\nFRAME OCR\nF3 (00:10)\nJoint types' };
const figures = [{ n: 1, heading: 'A (00:00)', section: 1, caption: 'gear' }, { n: 2, heading: 'B (01:00)', section: 2, caption: 'joint' }];
assert.equal(sourcesFile({ result, figures, picked, sections, request: 'explain joints', lean: true }), '', 'a plain question sends no lecture sources');
const figs = sourcesFile({ result, figures, picked, sections, request: 'which figure shows this?', lean: true });
assert.match(figs, /Figure 2/);
assert.doesNotMatch(figs, /Figure 1 /, 'only the figures of the section sent');
assert.match(sourcesFile({ result, figures, picked, sections, request: 'what did the teacher say here?', lean: true }), /TRANSCRIPT EXCERPTS/);
assert.match(sourcesFile({ result, figures, picked, sections, request: 'explain joints' }), /FIGURES IN THE NOTES \(2;/, 'the whole-document pass keeps everything');

assert.equal(readPlan({ after: 'The pneumatic robotic system in F107 combines' }, []).after, 'The pneumatic robotic system');
assert.equal(readPlan({ after: 'Actuators supply motion at the joints' }, []).after, 'Actuators supply motion at the joints');
// whole-document pass: one text change sends the sections only; figures, diagrams, checking or a general optimise keep everything
for (const q of ['Add an “In simple words” explanation with an everyday example to every topic that has none',
  'rewrite all sections as bullet points, keeping every fact', 'fix the spelling and grammar in the whole notes only',
  'optimise the whole notes, only add the simple explanations', 'shorten every section']) assert.equal(textOnlyPass(q), true, q);
for (const q of ['optimise the whole notes', 'Optimise the whole notes: simple explanations in every topic, no repeated figures, clean diagrams',
  'polish all notes and make them simpler', 'simplify every topic and check it against the transcript',
  'remove duplicate figures in the whole document', 'make the whole notes better']) assert.equal(textOnlyPass(q), false, q);
console.log('assistant budget ok');

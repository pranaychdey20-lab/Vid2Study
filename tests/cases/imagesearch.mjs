import assert from 'node:assert/strict';
import { parseCommons, parseOpenverse, parseLinks, mergeCandidates, asksForPicture, choosesItself, readPlan, readPick } from './lib/image-search.js';
import { addWebFigure, figureList } from './lib/notes-figures.js';
import { unconfirmedQuote } from './lib/figure-dedupe.js';

const commons = parseCommons({ query: { pages: { 2: { index: 2, title: 'File:Pneumatic arm.jpg', imageinfo: [{ mime: 'image/jpeg', thumburl: 'https://upload.wikimedia.org/x/1000px-a.jpg', descriptionurl: 'https://commons.wikimedia.org/wiki/File:Pneumatic_arm.jpg', extmetadata: { LicenseShortName: { value: '<b>CC BY 4.0</b>' } } }] },
  1: { index: 1, title: 'File:Doc.svg', imageinfo: [{ mime: 'image/svg+xml', thumburl: 'https://upload.wikimedia.org/d.svg' }] } } } });
assert.equal(commons.length, 1);
assert.equal(commons[0].license, 'CC BY 4.0');
assert.match(commons[0].thumb, /360px-/);
const open = parseOpenverse({ results: [{ url: 'https://ex.org/a.jpg', foreign_landing_url: 'https://www.ex.org/p', title: 'A [bad] *title*', license: 'by', license_version: '2.0' }, { url: 'http://insecure.org/b.jpg' }] });
assert.equal(open.length, 1);
assert.equal(open[0].title, 'A bad title');
assert.equal(open[0].source, 'ex.org');
assert.equal(parseLinks({ images: [{ url: 'javascript:alert(1)' }, { url: 'https://a.org/z.png' }] }).length, 1);
assert.equal(mergeCandidates([commons, open, open]).length, 2);

assert.equal(asksForPicture('Add a picture of the pneumatic robotic system here'), true);
assert.equal(asksForPicture('find an image of a SCARA robot on the web'), true);
assert.equal(asksForPicture('paste this image after that paragraph', { attached: 1 }), true);
assert.equal(asksForPicture('Move figure 7 into the next section'), false);
assert.equal(asksForPicture('add an image processing example with a histogram'), false);
assert.equal(asksForPicture('explain this slide'), false);
assert.equal(choosesItself('add a picture of the arm, choose one and paste it'), true);
assert.equal(choosesItself('add a picture of the arm'), false);
const sections = [{ n: 1 }, { n: 2 }];
assert.equal(readPlan({ queries: ['pneumatic arm'], section: 'S2', after: 'The pneumatic' }, sections).section.n, 2);
assert.equal(readPick({ pick: 9 }, 3).index, -1);
assert.equal(readPick({ pick: 2 }, 3).index, 1);

const result = { frames: [{ index: 4, figure: 1, filename: 'a.png' }], summary_raw: '### One (00:00)\n\nText one.\n\n[[FRAME:4]]\n\n### Two (01:00)\n\nThe pneumatic system has cylinders.\n\nMore.',
  summary_markdown: '### One (00:00)\n\nText one.\n\n![Figure 1: x](images/a.png)\n*FIG 1 · 00:10 — Slide.*\n\n### Two (01:00)\n\nThe pneumatic system has cylinders.\n\nMore.' };
const added = addWebFigure(result, { file: 'web-1.jpg', heading: 'Two (01:00)', anchor: 'The pneumatic system', caption: 'A pneumatic robot arm', source: 'https://ex.org/p_(1)', sourceName: 'ex.org' });
assert.match(added.summary_markdown, /cylinders\.\n\n!\[Figure 2: A pneumatic robot arm\]\(images\/web-1\.jpg\)\n\*FIG 2 · web — A pneumatic robot arm \(from the web, not the lecture: \[ex\.org\]\(https:\/\/ex\.org\/p_%281%29\)\)\.\*/);
assert.match(added.summary_raw, /cylinders\.\n\n\[\[FRAME:5\]\]/);
assert.equal(figureList({ ...result, ...added })[1].time, 'web');
assert.equal(added.frames.at(-1).type, 'web');

const q = unconfirmedQuote('On the slide', 'Robots never rest', '03:10', 12, 'Robots n3ver rest');
assert.match(q, /^> \*\*On the slide \(03:10\):\*\* Robots never rest\n> \*/);
assert.match(q, /Its raw reading of that slide: “Robots n3ver rest”\. Compare with frame F12\./);
assert.match(unconfirmedQuote('Quote', 'x', '', 0, ''), /could read no text/);
console.log('image search ok');

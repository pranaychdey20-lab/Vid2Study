import assert from 'node:assert/strict';
import {
  parseCommons, parseOpenverse, parseBrave, parseLinks, parsePageImages, mergeCandidates, asksForPicture, excludesPeople,
  allowsRelatedPictures, choosesItself, readPlan, readPick, readImageReview, rankPictures, readPictureRecommendation,
  searchImages, searchImagePages, searchBraveImages, loadSearchPictures, pictureSources
} from './lib/image-search.js';
import { calls, failures } from './lib/llm.js';
import { lookupAssistantWeb } from './lib/websearch.js';
import { addWebFigure, addWebFigures, figureList } from './lib/notes-figures.js';
import { unconfirmedQuote } from './lib/figure-dedupe.js';

const commons = parseCommons({ query: { pages: { 2: { index: 2, title: 'File:Pneumatic arm.jpg', imageinfo: [{ mime: 'image/jpeg', thumburl: 'https://upload.wikimedia.org/x/960px-a.jpg', descriptionurl: 'https://commons.wikimedia.org/wiki/File:Pneumatic_arm.jpg', extmetadata: { LicenseShortName: { value: '<b>CC BY 4.0</b>' } } }] },
  1: { index: 1, title: 'File:Doc.svg', imageinfo: [{ mime: 'image/svg+xml', thumburl: 'https://upload.wikimedia.org/d.svg' }] } } } });
assert.equal(commons.length, 1);
assert.equal(commons[0].license, 'CC BY 4.0');
assert.equal(commons[0].thumb, 'https://upload.wikimedia.org/x/960px-a.jpg');
const open = parseOpenverse({ results: [{ url: 'https://ex.org/a.jpg', foreign_landing_url: 'https://www.ex.org/p', title: 'A [bad] *title*', license: 'by', license_version: '2.0' }, { url: 'http://insecure.org/b.jpg' }] });
assert.equal(open.length, 1);
assert.equal(open[0].title, 'A bad title');
assert.equal(open[0].source, 'ex.org');
assert.equal(parseLinks({ images: [{ url: 'javascript:alert(1)' }, { url: 'https://a.org/z.png' }] }).length, 1);
assert.equal(mergeCandidates([commons, open, open]).length, 2);
const sourceOnly = parseLinks({ images: [{ page: 'https://manufacturer.example/robot', title: 'Pneumatic robot' }] });
assert.equal(sourceOnly[0].url, '');
assert.equal(mergeCandidates([sourceOnly, sourceOnly]).length, 1);
const article = '<meta content="/cover.jpg?width=800&amp;format=webp" property="og:image"><img alt="Site logo" src="/logo.png">' +
  '<figure><img src="/plot.png"><figcaption>Workspace plot</figcaption></figure>' +
  '<figure id="fig1"><img src="/blank.png" data-src="figures/arm.jpg"><figcaption>Three-axis pneumatic radial arm</figcaption></figure>';
assert.deepEqual(parsePageImages(article, 'https://manufacturer.example/paper/article#fig1').map(c => c.url), [
  'https://manufacturer.example/paper/figures/arm.jpg', 'https://manufacturer.example/plot.png', 'https://manufacturer.example/cover.jpg?width=800&format=webp'
]);
assert.deepEqual(parsePageImages('<meta property="og:image" content="javascript:alert(1)">', sourceOnly[0].page), []);
assert.equal(pictureSources({ text: 'Found the figure.', sources: [{ url: 'https://publisher.example/paper#fig1' }] })[0].page, 'https://publisher.example/paper#fig1');
assert.equal(pictureSources({ text: 'Found [a figure](https://publisher.example/paper#fig1).' })[0].page, 'https://publisher.example/paper#fig1');
assert.equal(parseCommons({ query: { pages: { 1: { title: 'File:Arm.svg', imageinfo: [{ mime: 'image/svg+xml', thumburl: 'https://upload.wikimedia.org/1000px-Arm.svg.png' }] } } } }).length, 1);

assert.equal(asksForPicture('Add a picture of the pneumatic robotic system here'), true);
assert.equal(asksForPicture('find an image of a SCARA robot on the web'), true);
const fromScreenshot = 'check the section, which type of pneumatic robotic system it is talking about and give me pictures that doesnt have any human being, just the robot';
assert.equal(asksForPicture(fromScreenshot), true);
assert.equal(excludesPeople(fromScreenshot), true);
assert.equal(asksForPicture('how pneumatic robotic system looks like?'), true);
assert.equal(asksForPicture('find images like Figure 2 with no people'), true);
assert.equal(asksForPicture('i need you search an image for the robotic system without humans around it'), true);
assert.equal(asksForPicture('web search and find Radial-arm pneumatic robotic system without people in view'), true);
assert.equal(asksForPicture('without people around it', { previous: true }), true);
assert.equal(asksForPicture('without people around it'), false);
assert.equal(asksForPicture('paste this image after that paragraph', { attached: 1 }), true);
assert.equal(asksForPicture('Add this image below the paragraph https://images.example/robot.jpg'), true);
assert.equal(asksForPicture('Move figure 7 into the next section'), false);
assert.equal(asksForPicture('Crop the photo in Figure 7', { web: true }), false);
assert.equal(asksForPicture('add an image processing example with a histogram'), false);
assert.equal(asksForPicture('explain this slide'), false);
assert.equal(choosesItself('add a picture of the arm, choose one and paste it'), true);
assert.equal(choosesItself('add a picture of the arm'), false);
assert.equal(allowsRelatedPictures('The exact same robot only, no alternatives.'), false);
const sections = [{ n: 1 }, { n: 2 }];
assert.equal(readPlan({ queries: ['pneumatic arm'], section: 'S2', after: 'The pneumatic' }, sections).section.n, 2);
assert.deepEqual(readPlan({ queries: ['cylindrical robot', 'robot trainer', 'cylindrical robot', 'rotary pneumatic manipulator'] }, sections).queries,
  ['cylindrical robot', 'robot trainer', 'rotary pneumatic manipulator']);
const review = { matches: [
  { picture: 1, hasPeople: true, caption: 'A person holding the arm' },
  { picture: 2, hasPeople: null, caption: 'An obscured workstation' },
  { picture: 4, hasPeople: false, title: 'Cylindrical pneumatic robot', caption: 'A vertical column carries a sliding arm and gripper', match: 'direct', score: 92 },
  { picture: 4, hasPeople: false, caption: 'Repeated choice' },
  { picture: 3, caption: 'People check omitted' },
  { picture: 5, hasPeople: false, title: 'Swing arm', caption: 'A simpler pneumatic sprue picker shows a rotary joint', match: 'related', score: 96 },
  { picture: 9, hasPeople: false, caption: 'Outside the batch' }
] };
const ranked = rankPictures(readImageReview(review, 5, { noPeople: true }));
assert.deepEqual(ranked, [
  { index: 3, match: 'direct', score: 92, title: 'Cylindrical pneumatic robot', caption: 'A vertical column carries a sliding arm and gripper' },
  { index: 4, match: 'related', score: 96, title: 'Swing arm', caption: 'A simpler pneumatic sprue picker shows a rotary joint' }
]);
assert.deepEqual(readImageReview(review, 5, { noPeople: true, allowRelated: false }), ranked.slice(0, 1));
assert.deepEqual(rankPictures(readImageReview({ matches: [review.matches[5]] }, 5, { noPeople: true })), ranked.slice(1));
assert.deepEqual(readPictureRecommendation({ pictures: [2, 1] }, ranked).indices, [0]);
assert.deepEqual(readPictureRecommendation({ pictures: [1, 2, 2, 99], reason: 'Shows two different mechanisms.' }, ranked).indices, [0, 1]);
assert.throws(() => readImageReview({}, 4), /did not return a picture review/);

// A failed public index does not prevent the selected Codex model from finding image sources.
const fetchOriginal = globalThis.fetch;
try {
  let braveCalls = 0;
  const provider = { type: 'codexcli' };
  const options = { provider, model: 'default', key: 'test-key' };
  globalThis.fetch = async (url, request) => {
    const address = new URL(url);
    assert.equal(address.host, 'api.search.brave.com');
    assert.equal(address.pathname, '/res/v1/web/search');
    assert.equal(request.headers['X-Subscription-Token'], 'test-key');
    assert.equal(request.redirect, 'error');
    braveCalls++;
    return Response.json({ web: { results: [{ url: 'https://brave.example/result', title: 'Brave result', description: '<b>Text</b> result' }] } });
  };
  failures.push({ task: 'WEB_LOOKUP', reply: JSON.stringify({ results: [{ url: 'https://model.example/result' }] }) });
  const native = await lookupAssistantWeb('pneumatic robot', options);
  assert.equal(native[0].url, 'https://model.example/result');
  assert.equal(braveCalls, 0, 'a successful model search leaves Brave untouched');
  const previousCalls = calls.length;
  const brave = await lookupAssistantWeb('pneumatic robot', { ...options, preferBrave: true });
  assert.equal(brave[0].snippet, 'Text result');
  assert.equal(calls.length, previousCalls, 'explicit Brave search skips model search');
  failures.pop();
  failures.push({ task: 'WEB_LOOKUP', reply: '{"results":[]}' });
  assert.equal((await lookupAssistantWeb('pneumatic robot', options))[0].url, 'https://brave.example/result');
  assert.equal((await lookupAssistantWeb('pneumatic robot', { ...options, provider: { type: 'openai' } }))[0].url, 'https://brave.example/result');
  assert.equal(braveCalls, 3);
} finally {
  failures.pop();
  globalThis.fetch = fetchOriginal;
}
try {
  globalThis.fetch = async () => new Response('', { status: 503 });
  failures.push({ task: 'IMAGE_LINKS', reply: JSON.stringify({ images: [{ page: 'https://manufacturer.example/robot' }] }) });
  const candidates = await searchImages({ subject: 'Pneumatic robots', topic: 'Visible air cylinders', queries: ['pneumatic robot'], noPeople: true, comparison: true },
    { provider: { type: 'codexcli' }, model: 'gpt-6.2-sol:medium' });
  assert.equal(candidates[0].page, 'https://manufacturer.example/robot');
  assert.equal(calls.at(-1).search, true);
  assert.equal(calls.at(-1).singleRequest, true);
  assert.ok(!calls.at(-1).json, 'JSON response mode disables live web search');
} finally {
  globalThis.fetch = fetchOriginal;
}

const braveResponse = { results: [{ title: 'Radial arm', url: 'https://publisher.example/paper', properties: { url: 'https://images.example/robot.jpg' }, thumbnail: { src: 'https://thumbs.example/robot.webp' } }] };
assert.deepEqual(parseBrave(braveResponse)[0], {
  title: 'Radial arm', page: 'https://publisher.example/paper', url: 'https://images.example/robot.jpg',
  thumb: 'https://thumbs.example/robot.webp', source: 'publisher.example', license: ''
});
try {
  const queries = [];
  globalThis.fetch = async (url, options) => {
    const address = new URL(url);
    if (address.hostname !== 'api.search.brave.com') {
      assert.equal(options.headers?.['X-Subscription-Token'], undefined);
      return Response.json({});
    }
    assert.equal(address.pathname, '/res/v1/images/search');
    assert.equal(options.headers['X-Subscription-Token'], 'test-key');
    assert.equal(options.redirect, 'error');
    queries.push(address.searchParams.get('q'));
    return Response.json(braveResponse);
  };
  const brief = { queries: ['cylindrical pneumatic robot'], relatedQueries: ['rotary pneumatic trainer'], allowRelated: true };
  await searchImages(brief);
  assert.deepEqual(queries, [], 'primary search does not call Brave');
  assert.deepEqual(await searchBraveImages(brief, { key: '' }), []);
  assert.deepEqual(queries, [], 'fallback without a configured key makes no requests');
  const results = await searchBraveImages(brief, { key: 'test-key' });
  assert.deepEqual(queries, ['cylindrical pneumatic robot', 'rotary pneumatic trainer']);
  assert.equal(results[0].page, 'https://publisher.example/paper');
} finally {
  globalThis.fetch = fetchOriginal;
}

// Recover from empty image indexes and a dead image URL by finding and loading a figure on the source page.
const bitmapOriginal = globalThis.createImageBitmap;
const documentOriginal = globalThis.document;
try {
  globalThis.createImageBitmap = async blob => {
    assert.equal(blob.type, 'image/jpeg');
    return { width: 640, height: 480 };
  };
  const blob = new Blob(['test'], { type: 'image/jpeg' });
  globalThis.document = { createElement: () => ({ getContext: () => ({ fillRect() {}, drawImage() {} }), toBlob: cb => cb(blob) }) };
  globalThis.fetch = async url => {
    const address = new URL(url);
    if (address.hostname === 'html.duckduckgo.com') return new Response('<a class="result__a" href="https://manufacturer.example/paper/article#fig1">Cylindrical pneumatic robot</a>');
    if (address.pathname === '/paper/article') return new Response(article);
    if (address.pathname === '/paper/figures/arm.jpg') return new Response(blob);
    return new Response('', { status: 404 });
  };
  const pages = await searchImagePages({ subject: 'Pneumatic radial-arm robotic system', queries: ['cylindrical pneumatic robot'] });
  const loaded = await loadSearchPictures({ ...pages[0], url: 'https://manufacturer.example/dead.jpg' });
  assert.equal(loaded[0].page, 'https://manufacturer.example/paper/article#fig1');
  assert.equal(loaded[0].title, 'Three-axis pneumatic radial arm');
  assert.equal(loaded[0].blob, blob);
  assert.equal(loaded.length, 1);
} finally {
  globalThis.fetch = fetchOriginal;
  globalThis.createImageBitmap = bitmapOriginal;
  globalThis.document = documentOriginal;
}
assert.equal(readPick({ pick: 9 }, 3).index, -1);
assert.equal(readPick({ pick: 2 }, 3).index, 1);

const result = { frames: [{ index: 4, figure: 1, filename: 'a.png' }], summary_raw: '### One (00:00)\n\nText one.\n\n[[FRAME:4]]\n\n### Two (01:00)\n\nThe pneumatic system has cylinders.\n\nMore.',
  summary_markdown: '### One (00:00)\n\nText one.\n\n![Figure 1: x](images/a.png)\n*FIG 1 · 00:10 — Slide.*\n\n### Two (01:00)\n\nThe pneumatic system has cylinders.\n\nMore.' };
const added = addWebFigure(result, { file: 'web-1.jpg', heading: 'Two (01:00)', anchor: 'The pneumatic system', caption: 'A pneumatic robot arm', source: 'https://ex.org/p_(1)', sourceName: 'ex.org' });
assert.match(added.summary_markdown, /cylinders\.\n\n!\[Figure 2: A pneumatic robot arm\]\(images\/web-1\.jpg\)\n\*FIG 2 · web — A pneumatic robot arm \(from the web, not the lecture: \[ex\.org\]\(https:\/\/ex\.org\/p_%281%29\)\)\.\*/);
assert.match(added.summary_raw, /cylinders\.\n\n\[\[FRAME:5\]\]/);
assert.equal(figureList({ ...result, ...added })[1].time, 'web');
assert.equal(added.frames.at(-1).type, 'web');
const pair = addWebFigures(result, [
  { file: 'prototype.jpg', caption: 'Cylindrical prototype', source: 'https://research.example/prototype' },
  { file: 'diagram.jpg', caption: 'Cylinder diagram', source: 'https://research.example/diagram' }
], { heading: 'Two (01:00)', anchor: 'The pneumatic system' });
assert.match(pair.summary_raw, /system has cylinders\.\n\n\[\[FRAME:5\]\]\n\n\[\[FRAME:6\]\]/);
assert.deepEqual(figureList(pair).map(f => [f.file, f.n]), [['a.png', 1], ['prototype.jpg', 2], ['diagram.jpg', 3]]);
assert.match(pair.summary_markdown, /https:\/\/research\.example\/prototype.*\n\n!\[Figure 3: Cylinder diagram\]/);

const q = unconfirmedQuote('On the slide', 'Robots never rest', '03:10', 12, 'Robots n3ver rest');
assert.match(q, /^> \*\*On the slide \(03:10\):\*\* Robots never rest\n> \*/);
assert.match(q, /Its raw reading of that slide: “Robots n3ver rest”\. Compare with frame F12\./);
assert.match(unconfirmedQuote('Quote', 'x', '', 0, ''), /could read no text/);
console.log('image search ok');

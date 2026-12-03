import assert from 'node:assert/strict';
import { describeGray, samePicture, filterCaptures, captureNumber, dropMarker } from './lib/image-dedupe.js';
import { assignmentImageCap } from './lib/practice-paper.js';

// 200x120 white pictures with black rectangles; `pad` adds a plain margin around the same drawing
const picture = (rects, pad = 0, bg = 255) => {
  const w = 200 + pad * 2, h = 120 + pad * 2, g = new Uint8Array(w * h).fill(bg);
  for (const [x, y, rw, rh] of rects) for (let j = y; j < y + rh; j++) for (let i = x; i < x + rw; i++) g[(j + pad) * w + i + pad] = bg > 128 ? 0 : 255;
  return describeGray(g, w, h);
};
const robot = [[10, 10, 60, 8], [10, 10, 8, 90], [10, 95, 150, 8], [150, 40, 8, 63], [60, 50, 30, 30]];
assert.equal(picture([]).blank, true, 'a flat rectangle');
assert.equal(picture([[2, 2, 6, 6]], 0, 30).blank, true, 'a dark box with a tiny broken-image icon');
assert.equal(picture(robot).blank, false);
assert.equal(picture([[20, 60, 4, 9], [60, 60, 9, 3], [110, 60, 3, 9]]).blank, false, 'a few thin strokes spread wide: a short equation');
assert.ok(samePicture(picture(robot), picture(robot, 30)), 'the same drawing with a wider margin');
assert.ok(!samePicture(picture(robot), picture([...robot, [100, 20, 30, 14]])), 'one more label: a different picture');
assert.ok(!samePicture(picture(robot), picture([...robot, [100, 20, 3, 4]])), 'even a mark the size of one digit stroke');

const file = (name, s) => ({ name, s });
const read = async f => f.s;
const a = file('Captured image 1.png', picture(robot)), b = file('Captured image 2.png', picture(robot, 12)), c = file('Captured image 3.png', picture([]));
const d = file('Captured image 4.png', picture([[20, 20, 100, 60]]));
const sorted = await filterCaptures([b, c, d], [a], read);
assert.deepEqual(sorted.keep, [d]);
assert.deepEqual(sorted.skipped.map(x => [x.file.name, x.twin?.name || null]), [[b.name, a.name], [c.name, null]]);
assert.equal(captureNumber(b), 2);
assert.equal(captureNumber({ name: 'my scan.png' }), 0);
assert.equal(dropMarker('Q1\n[Captured image 2: arm]\n[Text read from image 2: x y]\nQ2 [Captured image 12]', 2), 'Q1\n\nQ2 [Captured image 12]');

assert.equal(assignmentImageCap({ bundleFiles: true }, { type: 'claudecli' }), Infinity);
assert.equal(assignmentImageCap({ bundleFiles: true }, { type: 'codexcli' }), Infinity);
assert.equal(assignmentImageCap({ bundleFiles: false }, { type: 'codexcli' }), 8);
assert.equal(assignmentImageCap({ bundleFiles: true }, { type: 'gemini' }), 8);
console.log('capture filter ok');

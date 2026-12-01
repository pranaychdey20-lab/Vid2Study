import assert from 'node:assert/strict';
import { findGrid, tableFromWords } from './lib/table-ocr.js';

// A synthetic 600x300 picture of the confusion matrix: ruled grid, white background.
const W = 600, H = 300;
const gray = new Uint8Array(W * H).fill(255);
const hLines = [10, 80, 140, 200, 260], vLines = [10, 150, 300, 450, 590];
for (const y of hLines) for (let x = 10; x <= 590; x++) { gray[y * W + x] = 0; gray[(y + 1) * W + x] = 0; }
for (const x of vLines) for (let y = 10; y <= 260; y++) { gray[y * W + x] = 0; gray[y * W + x + 1] = 0; }
const grid = findGrid(gray, W, H);
assert.equal(grid.h.length, 5, 'five horizontal ruling lines');
assert.equal(grid.v.length, 5, 'five vertical ruling lines');
assert.ok(Math.abs(grid.h[1].pos - 80.5) < 1.5);

// Words as OCR returns them (position of each word); the header "Predicted" spans the right-hand columns.
const word = (text, cx, cy, conf = 95) => ({ text, x: cx - text.length * 5, y: cy - 10, w: text.length * 10, h: 20, conf });
const words = [
  word('Predicted', 375, 45),
  word('Positive', 375, 110), word('Negative', 520, 110),
  word('Actual', 80, 170), word('Positive', 225, 170), word('5', 375, 170), word('2', 520, 170),
  word('Negative', 225, 230), word('1', 375, 230), word('5', 520, 230)
];
const table = tableFromWords(words, grid);
assert.ok(table, 'a table is built');
assert.equal(table.cols, 4);
const lines = table.markdown.split('\n');
assert.match(lines[0], /^\|\s*\|\s*\|\s*Predicted/);
assert.match(lines[1], /^\| --- \| --- \| --- \| --- \|$/);
assert.ok(lines.some(line => /\|\s*Positive\s*\|\s*Negative\s*\|/.test(line)), 'column headers');
assert.ok(lines.some(line => /\|\s*Positive\s*\|\s*5\s*\|\s*2\s*\|/.test(line)), 'Positive row: 5 and 2');
assert.ok(lines.some(line => /\|\s*Negative\s*\|\s*1\s*\|\s*5\s*\|/.test(line)), 'Negative row: 1 and 5');
assert.ok(table.conf >= 90 && table.minConf >= 90);

// A borderless table: rows and columns come from the gaps between words.
const plain = tableFromWords([
  word('Name', 40, 20), word('Marks', 200, 20),
  word('Asha', 40, 60), word('35', 200, 60),
  word('Ravi', 40, 100), word('42', 200, 100)
], null);
assert.ok(plain);
assert.equal(plain.rows, 3);
assert.equal(plain.cols, 2);
assert.match(plain.markdown, /\| Asha \| 35 \|/);

// Not a table: one line of words gives nothing, so the picture stays.
assert.equal(tableFromWords([word('Hello', 40, 20), word('world', 120, 20)], null), null);
console.log('table ocr ok');

import assert from 'node:assert/strict';
import { createNotesStore } from './lib/notes-store.js';
import { createNotesView } from './lib/notes-view.js';
import { addWebFigures } from './lib/notes-figures.js';
import { putResult, getResult, getFrame } from './lib/db.js';

let shown = { key: 'k', summary_raw: 'A', summary_markdown: 'a', frames: [1] };
await putResult(shown);
const drawn = [];
const store = createNotesStore({ key: 'k', read: () => shown, redraw: (next) => { shown = next; drawn.push(next.summary_raw); } });
let changes = 0;
store.subscribe(() => changes++);

assert.equal(store.canUndo(), false);
await store.commit(() => ({ summary_raw: 'B', summary_markdown: 'b' }));
assert.equal((await getResult('k')).summary_raw, 'B');
assert.equal(shown.summary_markdown, 'b');
assert.equal(store.canUndo(), true);
await store.commit(() => ({ summary_raw: 'C', summary_markdown: 'c', frames: [2] }));
assert.deepEqual((await getResult('k')).frames, [2]);

await store.undo();
assert.equal(shown.summary_raw, 'B');
assert.deepEqual(shown.frames, [1], 'the figure list is restored with the text');
await store.undo();
assert.equal((await getResult('k')).summary_raw, 'A');
assert.equal(store.canUndo(), false);
assert.equal(await store.undo(), null, 'nothing left to undo');
await store.redo();
assert.equal(shown.summary_raw, 'B');
await store.commit(() => ({ summary_raw: 'D', summary_markdown: 'd' }));
assert.equal(store.canRedo(), false, 'a new edit clears redo');

// no change = no history entry
const before = changes;
await store.commit(() => ({}));
assert.equal(changes, before);

// notes changed elsewhere: refuse, never overwrite
await putResult({ ...shown, summary_raw: 'changed elsewhere' });
await assert.rejects(store.commit(() => ({ summary_raw: 'X' })), /changed in another tab/);
assert.equal((await getResult('k')).summary_raw, 'changed elsewhere');
// a failing transform writes nothing
shown = await getResult('k');
await assert.rejects(store.commit(() => { throw new Error('bad edit'); }), /bad edit/);
assert.equal((await getResult('k')).summary_raw, 'changed elsewhere');
const photos = [{ file: 'robot.jpg', blob: new Blob(['photo']) }, { file: 'cylinder.jpg', blob: new Blob(['diagram']) }];
await assert.rejects(store.commit(() => { throw new Error('bad pictures'); }, photos), /bad pictures/);
assert.equal(await getFrame('k/robot.jpg'), null);
await store.commit(() => ({ summary_raw: 'With two figures', frames: photos.map(picture => picture.file) }), photos);
assert.equal(await getFrame('k/robot.jpg'), photos[0].blob);
assert.equal(await getFrame('k/cylinder.jpg'), photos[1].blob);
await store.undo();
assert.equal(shown.summary_raw, 'changed elsewhere');
await store.redo();
assert.deepEqual(shown.frames, ['robot.jpg', 'cylinder.jpg']);

// Use the same view store that the assistant receives on the results and library pages.
const root = { innerHTML: '', addEventListener() {}, replaceChildren() {}, querySelectorAll: () => [] };
globalThis.document = {
  body: { classList: { toggle() {} } },
  createElement: () => ({ innerHTML: '', children: [], append() {}, prepend() {}, querySelector: () => null, querySelectorAll: () => [] })
};
const lecture = { key: 'notes-with-pictures', title: 'Pneumatic robots', figureCheck: 3,
  summary_raw: '### Pneumatic robots\n\nThe robot moves radially.', summary_markdown: '### Pneumatic robots\n\nThe robot moves radially.', frames: [] };
await putResult(lecture);
const view = createNotesView({ out: root });
await view.open(lecture.key);
await view.store.commit(current => {
  const { notes, ...patch } = addWebFigures(current, photos, { heading: 'Pneumatic robots' });
  return patch;
}, photos);
assert.equal(view.images.get('robot.jpg'), photos[0].blob);
assert.equal(view.images.get('cylinder.jpg'), photos[1].blob);
assert.equal((root.innerHTML.match(/src="blob:/g) || []).length, 2);
await view.release();
await view.open(lecture.key);
assert.equal((root.innerHTML.match(/src="blob:/g) || []).length, 2);
view.release();
console.log('notes store ok');

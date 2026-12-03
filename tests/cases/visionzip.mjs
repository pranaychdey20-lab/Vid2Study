// Every Vision AI model fails (503): the same frames go as files to the Claude CLI, and the job finishes.
globalThis.chrome = { runtime: { getURL: (p) => p } };
globalThis.createImageBitmap = async () => ({ width: 640, height: 360, close() {} });
globalThis.document = { createElement: () => ({ width: 0, height: 0, getContext: () => ({ drawImage() {} }), toBlob: (cb) => cb(new Blob([new Uint8Array(10)])) }) };
globalThis.fetch = async () => { throw new Error('offline'); };
const assert = (await import('node:assert')).default;
const { normalizeSettings, visionFallbackRef } = await import('./lib/settings.js');
const { writeBundle } = await import('./bridge/bundle.mjs');

const base = { providers: [{ id: 'g', type: 'gemini', name: 'G', apiKey: 'k', baseUrl: 'x' }], strong: { provider: 'g', model: 'BIG' } };
const cli = { id: 'c', type: 'claudecli', name: 'Claude CLI', apiKey: '', baseUrl: 'y' };
assert.equal(visionFallbackRef(normalizeSettings(base)), null, 'no CLI set up: no fallback');
const withCli = { ...base, providers: [...base.providers, cli] };
assert.equal(visionFallbackRef(normalizeSettings(withCli)).model, 'haiku');
assert.equal(visionFallbackRef(normalizeSettings({ ...withCli, visionFallback: { provider: 'c', model: 'sonnet' } })).model, 'sonnet');
assert.equal(visionFallbackRef(normalizeSettings({ ...withCli, visionZip: false })), null);

const b = writeBundle({ images: [{ mime: 'image/jpeg', b64: 'aGk=', label: 'F12 at 03:20:' }, { mime: 'image/png', b64: 'aGk=' }] });
assert.deepEqual(b.files, ['frames/image-1_F12.jpg', 'frames/image-2.png', 'README.txt']);
b.cleanup();

const lp = await import('./lib/local-pipeline.js');
for (const type of ['claudecli', 'codexcli']) assert.equal(lp.writerPicCap({ writerImages: 10, bundleFiles: true }, { type }), Infinity, type + ': no picture cap');
assert.equal(lp.writerPicCap({ writerImages: 10, bundleFiles: false }, { type: 'codexcli' }), 10);
assert.equal(lp.writerPicCap({ writerImages: 0, bundleFiles: true }, { type: 'codexcli' }), 0);
assert.equal(lp.writerPicCap({ writerImages: 20, bundleFiles: true }, { type: 'openai' }), 20);
const { getResult, putDraft, putFrame } = await import('./lib/db.js');
const { calls, failures } = await import('./lib/llm.js');
const run = async (key, extra) => {
  const settings = normalizeSettings({ ...withCli, vision: { provider: 'g', model: 'LITE' }, writerImages: 0, useVision: true, practiceQuestions: false, researchReferences: false, webSearch: false, ...extra });
  const frames = Array.from({ length: 4 }, (_, i) => ({ index: i + 1, t: 20 + i * 40, filename: `f${i + 1}.png`, h: String(i % 2).repeat(64), mh: String(i % 2).repeat(64), kinds: ['diagram'], words: 3 }));
  for (const f of frames) await putFrame(`${key}/${f.filename}`, new Blob(['frame']));
  const ocr = Object.fromEntries(frames.map((f) => [f.index, { text: `picture number ${f.index} ${'abcd'[f.index - 1].repeat(6)}`, conf: 90, words: 3, boxes: [] }]));
  await putDraft({ key, engine: 'local', warnings: [], ocr, kind: Object.fromEntries(frames.map((f) => [f.index, { kinds: f.kinds, blank: false }])), vis: {}, chunkNotes: {}, parts: {}, usage: {}, technical: true,
    segments: [{ start: 0, end: 200, text: 'we look at four different diagrams in this lecture' }], scan: { frames, duration: 200 } });
  return lp.runLocalPipeline({ mode: 'video', key, title: 'ZIP', course: 'C', settings, signal: new AbortController().signal, onProgress() {} });
};
failures.push({ model: 'LITE', status: 503, message: 'Gemini error 503: overloaded' });
await run('zip-ok', {});
const vision = calls.filter((c) => c.task === 'SCREEN' || c.task === 'DESCRIBE');
const viaFiles = vision.filter((c) => c.model === 'haiku');
assert.ok(viaFiles.some((c) => c.task === 'SCREEN') && viaFiles.some((c) => c.task === 'DESCRIBE'), 'both vision stages fall back');
assert.ok(viaFiles.every((c) => c.bundle === true && c.images > 0), 'frames travel as files');
assert.ok(vision.filter((c) => c.model === 'LITE').every((c) => !c.bundle));
assert.ok(await getResult('zip-ok'));

// Fallback off: the job pauses on the Vision AI, as before.
await assert.rejects(run('zip-off', { visionZip: false }), (e) => e.name === 'StageError' && /LITE/.test(e.info.model));
console.log('vision frame-file fallback ok');

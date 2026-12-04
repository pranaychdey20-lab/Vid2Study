import assert from 'node:assert/strict';
const { isResumable, interrupt, requeue } = await import('./lib/queue-recovery.js');
const { transcribeLocal, usableEngines, transcriptReport } = await import('./lib/stt.js');
const { adviceFor } = await import('./lib/stagefix.js');

// ---- unfinished jobs survive a restart and resume without starting over
const items = [{ kind: 'summary', status: 'running', startedAt: 1, regenerate: true }, { kind: 'summary', status: 'queued', regenerate: true },
  { kind: 'download', status: 'running' }, { kind: 'summary', status: 'done' }, { kind: 'summary', status: 'paused', pause: {} }];
interrupt(items);
assert.deepEqual(items.map(i => i.status), ['stopped', 'stopped', 'error', 'done', 'paused']);
assert.deepEqual(items.map(isResumable), [true, true, false, false, true]);
assert.deepEqual([requeue(items[0]).resume, items[0].regenerate, items[0].status], [true, false, 'queued'], 'a started job keeps its progress');
assert.equal(requeue(items[1]).regenerate, true, 'a job that never started still regenerates as asked');
assert.deepEqual(requeue(items[4], 'vision').skip, ['vision']);

// ---- whisper.cpp through the bridge: pieces are saved, a resume skips them, a failure carries a status (so the job pauses)
const SR = 16000;
const loud = new Float32Array(700 * SR).map((_, i) => (i % 50 < 25 ? 0.2 : -0.2));
const audio = { length: loud.length, slice: (a, b) => loud.subarray(a, b) };
let calls = 0, failAt = 2;
globalThis.fetch = async (url) => {
  assert.match(String(url), /\/stt\/transcribe\?engine=rishi&language=en$/);
  if (++calls === failAt) return { ok: false, status: 500, json: async () => ({ error: { message: 'GPU out of memory' } }) };
  return { ok: true, status: 200, json: async () => ({ segments: [{ start: 1, end: 4, text: `piece ${calls}` }] }) };
};
const saved = [];
const run = (resume) => transcribeLocal(audio, { bridge: { url: 'http://b', token: 't' }, engine: { id: 'rishi', name: 'Rishi transcriber', model: 'turbo' }, signal: new AbortController().signal, progress() {}, resume, onWindow: async w => saved.push(w) });
await assert.rejects(run(), e => e.status === 500 && /GPU out of memory/.test(e.message));
assert.equal(saved.at(-1).nextSec, 300);
calls = 0; failAt = 0;
const segs = await run(saved.at(-1));
assert.equal(calls, 2, 'only the two unfinished pieces are sent');
assert.deepEqual(segs.map(s => s.start), [1, 301, 601]);

// ---- the student can see whether the whole lecture was heard
assert.match(transcriptReport(segs, 700).warning, /looks incomplete/);
const full = Array.from({ length: 70 }, (_, i) => ({ start: i * 10, end: i * 10 + 10, text: 'a revolute joint turns about one single fixed axis in space here' }));
assert.equal(transcriptReport(full, 700).warning, '');
assert.match(transcriptReport(full, 700).line, /70 lines, 840 words/);
assert.match(adviceFor({ status: 429, reason: 'Rate limit reached', slot: 'stt' }), /local transcribers/);

// ---- the saved work is checked on resume: a doubtful transcript is done again, a good or confirmed one is kept
const { transcriptProblem, draftTranscriptProblem, forgetTranscript } = await import('./lib/stt.js');
const holed = full.filter(s => s.start < 200 || s.start > 480).concat({ start: 690, end: 700, text: 'and that is all for today' });
assert.match(transcriptProblem(holed, 700), /missing/);
assert.match(transcriptProblem([{ start: 0, end: 900, text: '(No speech was recognised in this video.)' }], 900), /No speech/);
assert.equal(transcriptProblem(full, 700), '');
assert.match(draftTranscriptProblem({ segments: segs, scan: { duration: 700 } }), /incomplete/);
assert.equal(draftTranscriptProblem({ segments: segs, transcriptOk: true }, 700), '');
assert.equal(draftTranscriptProblem({ segments: segs, fromCaptions: true }, 700), '');
const draft = forgetTranscript({ segments: segs, parts: { 0: 'x' }, digest: {}, ocr: { 1: 'kept' }, scan: {} });
assert.deepEqual([draft.segments, draft.digest, draft.parts, draft.ocr[1]], [undefined, undefined, {}, 'kept']);
// local engines: only installed ones, and an English-only engine never gets Hindi audio
const engines = [{ id: 'parakeet', ok: true, languages: 'en' }, { id: 'rishi', ok: true, languages: 'all' }, { id: 'x', ok: false, languages: 'all' }];
assert.deepEqual(usableEngines(engines, 'en').map(e => e.id), ['parakeet', 'rishi']);
assert.deepEqual(usableEngines(engines, 'hinglish').map(e => e.id), ['rishi']);
console.log('resume ok');
// provider names stay unique: a second Groq key becomes "Groq 2"
{
  const { uniqueName, normalizeSettings } = await import('./lib/settings.js');
  const list = [{ id: 'a', name: 'Groq' }, { id: 'b', name: 'groq 2' }];
  assert.equal(uniqueName('Groq', 'c', list), 'Groq 3');
  assert.equal(uniqueName('Groq', 'a', list), 'Groq', 'its own name is fine');
  const s = normalizeSettings({ providers: [{ id: 'a', name: 'Groq', type: 'openai' }, { id: 'b', name: 'Groq', type: 'openai' }] });
  assert.deepEqual(s.providers.map(p => p.name), ['Groq', 'Groq 2']);
  console.log('unique names ok');
}

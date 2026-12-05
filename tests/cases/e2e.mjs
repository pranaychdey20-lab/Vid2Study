globalThis.document = { createElement: () => ({ getContext: () => ({}) }) };
globalThis.chrome = { runtime: { getURL: (p) => p } };
const assert=(await import('node:assert')).default;
const { runLocalPipeline } = await import('./lib/local-pipeline.js');
const { getResult } = await import('./lib/db.js');
const { calls, failures } = await import('./lib/llm.js');
const { normalizeSettings } = await import('./lib/settings.js');
const settings = normalizeSettings({ providers:[{id:'g',type:'gemini',name:'G',apiKey:'k',baseUrl:'x'},{id:'o',type:'openai',name:'O',apiKey:'k',baseUrl:'http://localhost:11434/v1'}], strong:{provider:'g',model:'BIG'}, cheap:{provider:'o',model:'small'}, visuals:false, practiceQuestions:false, researchReferences:false });
settings.transcriptAudit = false; // the transcript audit has its own case (quality.mjs); these count the writer calls
globalThis.fetch = async () => { throw new Error("offline (tests never use the network)"); };
const mk=(min)=>{let s='';for(let t=0;t<min*60;t+=20) s+=`[${String(Math.floor(t/60)).padStart(2,'0')}:${String(t%60).padStart(2,'0')}] word ${t} blah blah\n`;return s;};
const run=async(key,min,extra={})=>{calls.length=0; const prog=[]; await runLocalPipeline({mode:'text',key,title:'T',course:'C',settings:{...settings,...extra},signal:new AbortController().signal,onProgress:(s,p,t)=>prog.push(s+':'+t),transcript:mk(min)}); return {r:await getResult(key),calls:[...calls],prog};};
// short
let a=await run('short',20);
assert.deepEqual(a.calls.map(c=>c.task),['WRITE']); assert.equal(a.calls[0].model,'BIG');
assert.match(a.calls[0].prompt, /compact Markdown[\s\S]*Preserve every substantive detail[\s\S]*extension builds the contents page/);
assert.match(a.r.summary_markdown,/# T\n\n## Overview\n\n- o/); assert.match(a.r.summary_markdown,/## Topics\n\n- 00:10 — Topic 1/); assert.ok(!/Exam hints/.test(a.r.summary_markdown)); // dropped even when the model writes one
assert.ok(!/\[\[VISUAL/.test(a.r.summary_markdown)); assert.equal(a.r.pipeline.route,'direct');
console.log('short ok', a.r.usage, a.r.model);
// A finished-looking response still needs an explicit verdict. A footer-only reply keeps its draft intact.
{
  const provider = { id: 'gemini-web', type: 'geminiweb', name: 'Gemini', apiKey: 'k', baseUrl: 'http://localhost' };
  const session = { backend: 'gemini-browser', chatId: 'sample-conversation' };
  failures.push(
    { task: 'WRITE', model: 'neon-high', reply: '## Overview\n- Learn motion\n\n## Detailed notes\n### Motion (00:10)\nMotion changes position.', session },
    { task: 'WRITE_CONTINUE', model: 'neon-high', reply: 'MISSING_DETAILS: NO' }
  );
  try {
    const { r, calls: records } = await run('missing-footer', 20, {
      providers: [...settings.providers, provider], strong: { provider: provider.id, model: 'neon-high' }
    });
    assert.deepEqual(records.map(call => call.task), ['WRITE', 'WRITE_CONTINUE']);
    assert.deepEqual(records[1].session, session);
    assert.match(records[0].prompt, /last nonblank line[\s\S]*MISSING_DETAILS: YES\nMISSING_DETAILS: NO/);
    assert.match(records[1].prompt, /previous reply omitted[\s\S]*last nonblank line/);
    assert.match(r.summary_markdown, /Motion changes position\./);
    assert.doesNotMatch(r.summary_markdown, /MISSING_DETAILS/);
    assert.equal(r.coverage[0].marker, 'no');
  } finally { failures.splice(-2); }
}
// A yes marker requests one continuation. Web sessions can reuse their existing evidence.
for (const type of ['geminiweb', 'openai', 'codexcli']) {
  const provider = { id: 'writer', type, name: 'Writer', apiKey: 'k', baseUrl: 'http://localhost' };
  const opts = { providers: [...settings.providers, provider], strong: { provider: 'writer', model: 'coverage-model' } };
  const original = '## Overview\n- o\n\n## Detailed notes\n### Motion (00:10)\nOriginal fact.\n\nLater fact.\n\n### Drives (09:00)\nOriginal drive detail.\n\n<!--NEEDS math=no-->';
  const session = { id: 'sample-conversation' };
  failures.push(
    { task: 'WRITE', model: 'coverage-model', reply: original + '\n<!--MISSING_DETAILS: yes-->', session },
    { task: 'WRITE_CONTINUE', model: 'coverage-model', reply: '### Motion (00:10)\n<!--AFTER: Original fact.-->\nRecovered detail.\n\n### Gears (04:00)\nNew topic.\n\n<!--MISSING_DETAILS: no-->' }
  );
  try {
    const { r, calls: records } = await run(`coverage-${type}`, 20, opts);
    assert.deepEqual(records.map(call => call.task), ['WRITE', 'WRITE_CONTINUE']);
    const continuation = records[1];
    if (type === 'geminiweb') {
      assert.deepEqual(continuation.session, session);
      assert.doesNotMatch(continuation.prompt, /word 0 blah/);
    } else {
      assert.equal(continuation.session, undefined);
      assert.match(continuation.attached, /word 0 blah/, 'the evidence travels as a file');
      assert.match(continuation.prompt, /Original fact/, 'the notes written so far stay in the message');
      assert.doesNotMatch(continuation.prompt, /word 0 blah/);
    }
    assert.match(r.summary_markdown, /### Motion[^\n]*\nOriginal fact\.\s+Recovered detail\.\s+Later fact/);
    assert.match(r.summary_markdown, /### Gears[^\n]*\s+New topic\.\s+### Drives/);
    assert.doesNotMatch(r.summary_markdown, /MISSING_DETAILS|<!--AFTER:/);
    failures[0].reply = original + '\n<!--MISSING_DETAILS: no-->';
    const complete = await run(`complete-${type}`, 20, opts);
    assert.deepEqual(complete.calls.map(call => call.task), ['WRITE']);
  } finally { failures.splice(-2); }
}
// long: 100 min -> map (cheap) + several write groups + final
for (const ending of ['', '\n<!--MISSING_DETAILS: no-->']) {
  const initial = '## Overview\n- Learn filtering\n## Detailed notes\n### Filtering (00:10)\nA mean filter smooths noisy pixels.' + ending;
  failures.push(
    { task: 'DIGEST', model: 'small', reply: '=== COVERAGE CHECKLIST ===\n[{"video":1,"at":"00:20","item":"Work out the mean-filter impulse result","anchors":["mean filter","58","6.44"]}]\n=== BRIEF ===\nFiltering.\n=== TIMELINE ===\n[00:20] mean filter example\n=== REFERENCES ===\n[]' },
    { task: 'WRITE', model: 'BIG', reply: initial },
    { task: 'WRITE_CONTINUE', model: 'BIG', reply: '### Filtering (00:10)\nThe mean filter gives $58/9 \\approx 6.44$.\n<!--MISSING_DETAILS: no-->' }
  );
  try {
    const outcome = await run(`checklist-${ending.length}`, 20, { researchReferences: true });
    assert.deepEqual(outcome.calls.map(call => call.task), ['DIGEST', 'WRITE', 'WRITE_CONTINUE']);
    assert.match(outcome.calls.at(-1).prompt, /Video 1 at 00:20: Work out the mean-filter impulse result/);
    assert.match(outcome.r.summary_markdown, /smooths noisy pixels[\s\S]*58\/9/);
    assert.equal(outcome.r.writerReplies[0].text, initial);
    assert.deepEqual(outcome.r.coverage[0].unmatched, []);
    assert.equal(outcome.r.coverage[0].checked, 1);
  } finally { failures.splice(-3); }
}
let b=await run('long',200,{writeFullTranscript:false});
const tasks=b.calls.map(c=>c.task); console.log(tasks.join(','));
assert.ok(tasks.filter(t=>t==='CHUNK').length>=14); assert.ok(b.calls.filter(c=>c.task==='CHUNK').every(c=>c.model==='small'));
assert.ok(b.calls.filter(c=>c.task==='WRITE').every(c=>c.model==='BIG')); assert.equal(tasks.at(-1),'FINAL');
assert.match(b.r.summary_markdown,/## Overview\n\n- ov/); assert.ok(!/Exam hints/.test(b.r.summary_markdown));
assert.equal(b.r.pipeline.route,'map-reduce'); assert.equal(b.r.model,'BIG');
console.log('long ok', b.r.usage.bySlot, b.r.pipeline.chunks);
// long, default: the strong model reads the FULL transcript in parts (no cheap summaries), parts in parallel
{
  const f = await run('longfull', 200, { writeFullTranscript: true });
  const t = f.calls.map((c) => c.task);
  assert.ok(!t.includes('CHUNK'), 'no cheap bullets in between');
  const w = f.calls.filter((c) => c.task === 'WRITE');
  assert.equal(w.length, 4, '200 min -> 4 parts of ~50 min');
  assert.ok(w.every((c) => c.model === 'BIG' && /word \d+ blah/.test(c.all)), 'raw transcript lines reach the writer');
  assert.ok(f.calls.filter((c) => c.task === 'FINAL').every((c) => c.model === 'small'), 'overview on the cheap model');
  assert.equal(f.r.pipeline.route, 'full-transcript');
  const q = await run('longq', 120, { writeFullTranscript: true, practiceQuestions: true });
  const qc = q.calls.find((c) => c.task === 'QUESTIONS');
  assert.ok(qc && qc.model === 'BIG', 'practice questions by the strong model');
  assert.equal(q.calls.filter((c) => c.task === 'WRITE').length, 2, '120 min -> 2 parts');
  assert.match(q.r.summary_markdown, /## Practice questions[\s\S]*\*\*Q1\.\*\*/);
  const separate = await run('separate-paper', 20, { practiceQuestions: true, practice: { provider: 'o', model: 'paper' } });
  const paper = separate.calls.find(c => c.task === 'QUESTIONS');
  assert.equal(paper?.model, 'paper');
  assert.match(paper.all, /RAW LECTURE TRANSCRIPT\n[\s\S]*word 0 blah blah/); // the transcript travels as a file
  assert.match(separate.r.summary_markdown, /Supplemental explanation continues here/);
  assert.doesNotMatch(paper.prompt, /Supplemental explanation continues here/);
  failures.push({ model: 'paper', task: 'QUESTIONS', reply: 'I seem to be encountering an error.' });
  try {
    await assert.rejects(run('invalid-paper', 20, { practiceQuestions: true, practice: { provider: 'o', model: 'paper' } }),
      error => error.info?.slot === 'practice');
    assert.equal(await getResult('invalid-paper'), undefined);
  } finally { failures.pop(); }
  console.log('full transcript + questions ok');
}
// resume after failure in the middle of map: second run reuses chunk notes
// web search fallback: the stub model cannot search, so the extension searches and the writer gets the snippets
{
  const realFetch = globalThis.fetch;
  const queries = [];
  globalThis.fetch = async u => {
    const url = new URL(String(u));
    if (url.hostname.includes('wikipedia')) return { ok: true, json: async () => ({ query: { search: [] } }) };
    const query = url.searchParams.get('q') || '';
    queries.push(query);
    return { ok: true, text: async () => '<a class="result__a" href="https://example.org/lesson">Word and blah examples</a>' };
  };
  const providers = [...settings.providers, { id: 'cli', type: 'codexcli', name: 'Codex', baseUrl: 'http://localhost' }];
  const opts = { webSearch: true, researchReferences: true, providers, strong: { provider: 'cli', model: 'cli' } };
  const none = await run('no-gap', 20, opts);
  assert.equal(queries.length, 0);
  assert.doesNotMatch(none.calls.find(c => c.task === 'WRITE').prompt, /WEB RESULTS|TOPIC RESEARCH/);
  failures.push({ task: 'DIGEST', model: 'small', reply: '=== BRIEF ===\nLecture topics\n=== TIMELINE ===\n[00:15] word blah\n=== REFERENCES ===\n[]\n=== RESEARCH GAPS ===\n[01:00] word blah' });
  try {
    const researched = await run('topic-web', 20, { ...opts, practiceQuestions: true });
    assert.deepEqual(queries, ['C word blah']);
    const writer = researched.calls.find(c => c.task === 'WRITE');
    assert.ok(!writer.search);
    assert.match(writer.attached, /WEB RESULTS[\s\S]*example\.org\/lesson/); assert.match(writer.prompt, /TOPIC RESEARCH/);
    assert.equal(researched.calls.find(c => c.task === 'QUESTIONS').search, true);
    queries.length = 0;
    const off = await run('web-off', 20, { ...opts, webSearch: false });
    assert.equal(queries.length, 0);
    assert.doesNotMatch(off.calls.find(c => c.task === 'WRITE').prompt, /WEB RESULTS|TOPIC RESEARCH/);
    for (const type of ['geminiweb']) {
      const webProvider = { id: 'web', type, name: 'Web', baseUrl: 'http://localhost' };
      const web = await run(`selective-${type}`, 20, {
        ...opts, providers: [...providers, webProvider], strong: { provider: 'web', model: 'web' }, practiceQuestions: true
      });
      assert.equal(queries.length, 0);
      assert.match(web.calls.find(c => c.task === 'WRITE').prompt, /skip web search entirely/);
      assert.doesNotMatch(web.calls.find(c => c.task === 'WRITE').prompt, /WEB RESULTS/);
      assert.match(web.calls.find(c => c.task === 'QUESTIONS').prompt, /Use web search if available/);
    }
  } finally {
    failures.pop();
    globalThis.fetch = realFetch;
  }
  console.log('web search fallback ok');
}
// a code example the writer left without output gets it from one extra call
{
  calls.length = 0;
  await runLocalPipeline({ mode: 'text', key: 'code1', title: 'CODEDEMO', course: 'C', settings, signal: new AbortController().signal, onProgress() {}, transcript: mk(10) });
  const r = await getResult('code1');
  assert.ok(calls.some((c) => c.task === 'OUTPUTS'));
  assert.match(r.summary_markdown, /print\(2 \+ 2\)\n```\n\n\*\*Output:\*\*\n```text\n4\n```/);
  console.log('outputs pass ok');
}
// A writer reply cut off by its output limit is continued, preserving the original draft.
{
  calls.length = 0;
  await runLocalPipeline({ mode: 'text', key: 'cut1', title: 'CUTOFF', course: 'C', settings, signal: new AbortController().signal, onProgress() {}, transcript: mk(2) });
  const r = await getResult('cut1');
  const w = calls.filter((c) => c.task === 'WRITE');
  assert.equal(w.length, 1);
  const more = calls.find(call => call.task === 'WRITE_CONTINUE');
  assert.match(more.prompt, /Carry on the same Markdown document/);
  assert.equal(more.attachments.length, 0, 'the continuation carries no data again: the conversation has it');
  assert.equal(more.history.length, 2);
  assert.ok(w[0].maxTokens >= 4000, 'a short video still gets room to write');
  assert.match(r.summary_markdown, /the end/);
  assert.match(r.summary_markdown, /half/);
  assert.equal(r.writerReplies.length, 2);
  assert.equal(r.writerReplies[0].truncated, true);
  assert.ok(!/\[\[/.test(r.summary_markdown), 'no raw markers in the notes');
  console.log('cut-off continuation ok');
}

// TEMP DEBUG dump + cheap trim above trimTokens (a reply that loses too much keeps the code-trimmed text)
{
  const d = await run('dbg1', 30, { trimTokens: 50 });
  assert.ok(d.calls.some((c) => c.task === 'TRIM' && c.model === 'small'), 'cheap model trims a long transcript');
  assert.ok(d.r.debug.includes('RAW TRANSCRIPT') && d.r.debug.includes('word 20 blah'), 'the full transcript is in the dump');
  assert.ok(d.r.debug.includes('(kept code trim)'));
  assert.ok(/#1 TRIM \| small/.test(d.r.debug), 'AI calls listed');
  const n = await run('dbg2', 30, { trimTokens: 0, debugDump: false });
  assert.ok(!n.calls.some((c) => c.task === 'TRIM')); assert.equal(n.r.debug, undefined);
  console.log('debug dump + trim ok');
}

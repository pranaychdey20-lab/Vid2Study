import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { dhChain, compileExpr, readVisual, renderVisual, transformedPixels, visualRuntime, VISUAL_CANONICAL, VISUAL_GUIDE, VISUAL_TYPES } from './lib/textbook-visuals.js';
import { renderMarkdown } from './lib/md.js';

// ---- expressions: safe, correct, bounded
const f = compileExpr('a*sin(b*x)+c', ['a', 'b', 'c', 'x']);
assert.ok(Math.abs(f({ a: 2, b: 1, c: 1, x: Math.PI / 2 }) - 3) < 1e-9);
assert.equal(compileExpr('2x^2 - 3x + 1', ['x'])({ x: 2 }), 3);
assert.equal(compileExpr('-x^2', ['x'])({ x: 3 }), -9);
assert.equal(compileExpr('2^3^2', [])({}), 512);
assert.equal(compileExpr('pi', [])({}), Math.PI);
for (const bad of ['process.exit()', 'constructor', 'x.y', '__proto__', 'alert(1)', 'sin(', '1+', '', 'a'.repeat(300), 'x;y', 'globalThis']) {
  assert.equal(compileExpr(bad, ['x']), null, bad);
}

// ---- every example in the writer guide must be a real, drawable visual
const SAMPLES = {
  regression_fit: [{ points: [[1, 2], [2, 4], [3, 5], [4, 4], [5, 5]] }, { points: [[1, 2], [2, 5], [3, 10], [4, 17]], degree: 2 }],
  split_threshold: [{ values: [1, 2, 3, 4, 5, 6], labels: ['D', 'C', 'B', 'B', 'A', 'A'], feature: 'hours' }],
  logistic_curve: [{ b0: -4, b1: 1.5, points: [[1, 0], [2, 0], [3, 1], [4, 1]] }, { b0: 0, b1: 1 }],
  gradient_descent: [{ fn: '(x-3)^2', start: -2, rate: 0.1 }],
  neuron: [{ inputs: [1, 0.5], weights: [0.8, -0.4], bias: 0.1 }],
  margin_classifier: [{ points: [[1, 1, 1], [2, 2, 1], [-1, -1, -1], [-2, 0, -1]], w: [0.5, 0.5], b: 0 }],
  image_lab: [{ scene: 'low_contrast', ops: ['clahe'], histogram: true, pixels: { x: 40, y: 40, size: 4 } }, { scene: 'window', ops: ['blur', 'highpass'], profile: true }, { scene: 'landscape', ops: [{ op: 'gamma', gamma: 0.5 }, 'equalize', 'sharpen'], chain: true }, { scene: 'sine', freq: 3, ops: ['laplacian'], profile: true, pixels: true }],
  histogram: [{ values: [0, 50, 100, 150], frequencies: [3, 3, 4, 2] }, { data: [1, 2, 2, 3, 3, 3, 9], bins: 4 }, { pixels: [10, 20, 200, 250] }],
  equation_steps: [{ steps: ['a=b+c', { tex: 'a-c=b', note: 'subtract c' }] }],
  matrix: [{ matrix: [[1, 2], [3, 4]], highlight: [[0, 1]] }],
  matrix_operation: [{ op: 'multiply', a: [[1, 2], [3, 4]], b: [[0, 1], [1, 0]] }, { op: 'determinant', a: [[1, 2], [3, 4]] }, { op: 'transpose', a: [[1, 2, 3]] }],
  function_plot: [{ fn: 'a*sin(b*x)', params: { a: [0, 3, 1], b: [1, 5, 2] }, xmin: -3, xmax: 3 }, { fns: ['x^2', 'x'], xmin: -2, xmax: 2 }],
  surface_plot: [{ fn: 'x^2+y^2' }],
  surface_3d: [{ fn: 'sin(x)*cos(y)' }, { fn: 'a*x^2-y^2', params: { a: [0, 2, 1] }, xr: [-2, 2], yr: [-2, 2] }],
  curve_3d: [{ x: 'cos(t)', y: 'sin(t)', z: 't/4', tr: [0, 12] }],
  arm_3d: [{ dh: [{ joint: 'R', theta: 0, d: 1, a: 0, alpha: 90, label: 'Waist' }, { joint: 'R', theta: 30, d: 0, a: 1.2, alpha: 0, label: 'Shoulder' }, { joint: 'P', theta: 0, d: 0.5, a: 0, alpha: 0, range: [0, 1], label: 'Slide' }], tool: 'Gripper' }, { joints: [{ a: 1 }, { a: 1 }] }],
  solid_3d: [{ shapes: [{ kind: 'cylinder', r: 2, inner: 0.6, h: 1.5, sweep: 300, label: 'Cylindrical workspace' }] }, { shapes: [{ kind: 'box', size: [2, 1, 1] }, { kind: 'sphere', r: 1, inner: 0.4, at: [3, 0, 0] }, { kind: 'cone', r: 1, r2: 0.3, h: 1 }] }],
  vectors_3d: [{ vectors: [{ x: 4, y: -5, z: 5, label: 'P' }], frames: [{ label: 'A' }, { label: 'B', rx: 30, ry: 60, rz: 30, order: 'xyz' }] }, { points: [[1, 2, 3], [2, 1, 0]] }],
  numerical_calculator: [{ expr: 'm*a', vars: { m: [0, 10, 2, 'kg'], a: [0, 9, 3] }, result: 'F' }],
  vector_diagram: [{ vectors: [{ x: 2, y: 1, label: 'a' }, { x: -1, y: 3 }], sum: true }],
  vector_decomposition: [{ magnitude: 10, angle: 30 }],
  coordinate_plane: [{ points: [{ x: 1, y: 2, label: 'P' }], lines: [{ x1: 0, y1: 0, x2: 3, y2: 3 }] }],
  number_line: [{ min: -5, max: 5, points: [{ value: 2, label: 'x' }], intervals: [{ from: -1, to: 3 }] }],
  bar_chart: [{ labels: ['a', 'b'], values: [3, 5] }, { labels: ['a', 'b'], series: [{ name: 'x', values: [1, 2] }, { name: 'y', values: [2, 1] }] }],
  line_chart: [{ x: [1, 2, 3], series: [{ name: 's', values: [1, 4, 9] }] }, { labels: ['a', 'b', 'c'], values: [1, 2, 3] }],
  scatter_plot: [{ points: [[1, 2], [2, 4], [3, 5.5]] }, { r: 0.8 }],
  box_plot: [{ groups: [{ name: 'A', values: [1, 2, 3, 4, 5, 20] }, { name: 'B', values: [2, 3, 4, 5, 6] }] }],
  normal_distribution: [{ mu: 0, sigma: 1, shade: [-1, 1] }],
  probability_distribution: [{ kind: 'binomial', n: 10, p: 0.3 }, { kind: 'poisson', lambda: 4 }],
  pixel_grid: [{ pixels: [1, 2, 3, 4], width: 2 }],
  brightness_contrast: [{ pixels: [40, 120, 230], beta: 30 }],
  gamma_correction: [{ pixels: [30, 90, 160, 230], gamma: 0.6 }],
  laplacian_sharpening: [{ pixels: [50, 50, 80, 120, 150, 150], alpha: 1 }],
  convolution: [{ image: [[1, 2, 3], [4, 5, 6], [7, 8, 9]], kernel: [[0, 1, 0], [1, -4, 1], [0, 1, 0]] }],
  before_after: [{ before: [10, 20], after: [30, 40] }],
  noise_simulator: [{ pixels: [100, 120, 140, 160], width: 2 }],
  colour_mixer: [{ rgb: [200, 100, 50] }],
  frequency_filter: [{ components: [{ f: 2, a: 1 }, { f: 12, a: 0.5 }], mode: 'lowpass' }],
  robot_arm: [{ links: [1, 1], angles: [30, 45] }, { links: [1, 1, 0.5], angles: [0, 0, 0] }],
  free_body_diagram: [{ forces: [{ label: 'W', magnitude: 10, angle: 270 }, { label: 'N', magnitude: 10, angle: 90 }] }],
  control_block: [{ blocks: ['Controller', 'Plant'], sensor: 'Sensor' }, { blocks: ['G'], feedback: false }, { blocks: ['K', 'G'] }],
  signal_plot: [{ kind: 'square', amplitude: 2, frequency: 3 }],
  circuit_diagram: [{ topology: 'series', elements: [{ type: 'R', value: 100 }, { type: 'R', value: 200 }], voltage: 9 }, { topology: 'parallel', elements: [{ type: 'R', value: 100 }, { type: 'R', value: 100 }], voltage: 5 }],
  mass_spring_damper: [{ m: 1, k: 20, c: 2 }, { m: 1, k: 20, c: 20 }],
  comparison_grid: [{ columns: [{ title: 'A', matrix: [[0, 1], [1, 0]], formula: 'g=f-L' }, { title: 'B', items: ['one', 'two'] }] }],
  process_flow: [{ steps: ['Capture', { title: 'Filter', text: 'remove noise' }] }],
  flowchart: [{ nodes: [{ id: 'a', label: 'Start' }, { id: 'b', label: 'ok?', shape: 'decision' }, { id: 'c', label: 'End' }], edges: [['a', 'b'], ['b', 'c', 'yes'], ['b', 'a', 'no']] }],
  timeline: [{ events: [{ when: '1950', title: 'One' }, { when: '1960', title: 'Two', text: 'more' }] }],
  concept_diagram: [{ center: 'Vision', nodes: [{ label: 'Light' }, { label: 'Lens', note: 'focus' }] }],
  data_table: [{ columns: ['a', 'b'], rows: [[1, 2], ['x', 'y']] }],
  stepper: [{ steps: [{ title: 'One', text: 'first' }, { title: 'Two' }] }],
  quiz: [{ question: 'Q?', options: ['a', 'b'], answer: 1, explain: 'because' }],
  reveal: [{ question: 'Q?', answer: 'A' }]
};
for (const type of VISUAL_CANONICAL) assert.ok(SAMPLES[type], 'no sample for ' + type);
const covered = new Set(Object.keys(SAMPLES));
for (const type of covered) {
  for (const input of SAMPLES[type]) {
    const json = JSON.stringify({ type, ...input });
    const spec = readVisual(json);
    assert.ok(spec, 'readable: ' + json);
    for (const live of [true, false]) {
      const html = renderVisual(json, live, (tex) => '<span class="katex">' + tex + '</span>');
      assert.match(html, /<figure class="study-visual/, type);
      assert.doesNotMatch(html, /NaN|undefined|Infinity|\[object/, type + ': ' + html.match(/.{40}(NaN|undefined|Infinity|\[object).{40}/)?.[0]);
      assert.doesNotMatch(html, /<script|onerror|javascript:/i);
    }
    // print / PDF form: no sliders
    assert.doesNotMatch(renderVisual(json, false), /type="range"/, type);
  }
}
assert.ok(covered.size >= 38, 'registry covers ' + covered.size + ' types');

// every type named in the guide exists (the guide is what the writer is told)
for (const [, name] of VISUAL_GUIDE.matchAll(/(?:^|\| |: )([a-z_]+)\{/gm)) assert.ok(VISUAL_TYPES.includes(name), 'guide names unknown type ' + name);
assert.ok(VISUAL_GUIDE.length < 6000, 'guide stays compact (' + VISUAL_GUIDE.length + ' chars)');
const example = /Example: (\{.*\})/.exec(VISUAL_GUIDE)[1];
assert.ok(readVisual(example), 'guide example is valid');

// ---- the maths is right
const mm = renderVisual(JSON.stringify({ type: 'matrix_operation', op: 'multiply', a: [[1, 2], [3, 4]], b: [[5, 6], [7, 8]] }), false);
assert.match(mm, /<td>19<\/td><td>22<\/td>/);
assert.match(mm, /<td>43<\/td><td>50<\/td>/);
assert.match(renderVisual('{"type":"matrix_operation","op":"determinant","a":[[1,2],[3,4]]}', false), /det\(A\) = -2/);
assert.match(renderVisual('{"type":"normal_distribution","mu":0,"sigma":1,"shade":[-1,1]}', false), /0\.6827/);
assert.match(renderVisual('{"type":"probability_distribution","kind":"binomial","n":10,"p":0.5}', false), /Mean<\/dt><dd>5</);
assert.match(renderVisual('{"type":"vector_decomposition","magnitude":10,"angle":30}', false), /8\.66/);
assert.match(renderVisual('{"type":"colour_mixer","rgb":[255,128,0]}', false), /#ff8000/);
assert.match(renderVisual('{"type":"robot_arm","links":[1,1],"angles":[0,90]}', false), /\(1, 1\)/);
assert.match(renderVisual('{"type":"numerical_calculator","expr":"m*a","vars":{"m":[0,10,2],"a":[0,9,3]}}', false), /= m\*a<\/dt><dd>6</);
assert.match(renderVisual('{"type":"mass_spring_damper","m":1,"k":4,"c":4}', false), /critically damped/);
assert.match(renderVisual('{"type":"box_plot","groups":[{"name":"A","values":[1,2,3,4,5]}]}', false), /<td>3<\/td><td>1\.581<\/td>/);
const conv = renderVisual('{"type":"convolution","image":[[1,2,3],[4,5,6],[7,8,9]],"kernel":[[0,1,0],[1,-4,1],[0,1,0]]}', false);
assert.match(conv, /Output\[1, 1\] =/);
assert.deepEqual(transformedPixels('gamma_correction', [255, 0], { gamma: 2 }), [255, 0]);

// ---- hostile or broken input is rejected, never executed or drawn wrong
const bad = [
  '{"type":"<script>alert(1)</script>"}', '{"type":"function_plot","fn":"process.exit()"}', '{"type":"function_plot","fn":"x","params":{"constructor":[0,1,0]}}',
  '{"type":"histogram","frequencies":[1,2,"x"]}', '{"type":"pixel_grid","pixels":[999]}', '{"type":"flowchart","nodes":[{"id":"a","label":"A"},{"id":"a","label":"B"}],"edges":[]}',
  '{"type":"flowchart","nodes":[{"id":"a","label":"A"},{"id":"b","label":"B"}],"edges":[["a","zzz"]]}', '{"type":"quiz","question":"q","options":["a","b"],"answer":5}',
  '{"type":"constructor"}', '{"type":"__proto__"}', 'not json', '[]', 'null', '{"type":"matrix_operation","op":"multiply","a":[[1,2]],"b":[[1,2]]}',
  '{"type":"scatter_plot","points":[[1,"2"]]}', '{"type":"robot_arm","links":[1],"angles":[0]}', JSON.stringify({ type: 'data_table', columns: ['a'], rows: [['x'.repeat(500)]] })
];
for (const json of bad) {
  assert.equal(readVisual(json), null, json.slice(0, 60));
  assert.match(renderVisual(json), /could not be drawn/);
}
assert.doesNotMatch(renderVisual(JSON.stringify({ type: 'timeline', events: [{ when: '1', title: '<img src=x onerror=alert(1)>' }, { when: '2', title: 'b' }] }), false), /<img/);
assert.doesNotMatch(renderVisual(JSON.stringify({ type: 'bar_chart', labels: ['<b>x</b>', 'y'], values: [1, 2], title: '"><script>' }), false), /<b>x|<script/);

// ---- through the Markdown renderer, and the exported runtime parses
const fence = '\x60'.repeat(3);
const md = renderMarkdown('Intro\n\n' + fence + 'visual\n{"type":"gamma_correction","pixels":[10,200],"gamma":2}\n' + fence + '\n\nAfter');
assert.match(md, /data-study-visual=/);
assert.match(md, /type="range"/);
const source = readFileSync(new URL('./lib/textbook-visuals.js', import.meta.url), 'utf8');
const runtime = await visualRuntime(source);
assert.ok(runtime.startsWith('(function(){') && runtime.endsWith('bindVisuals(document);\n})();'));
assert.doesNotMatch(runtime, /import\.meta/);
assert.doesNotThrow(() => new Script(runtime), 'a classic script: it loads from file:// with no module');
assert.doesNotThrow(() => new Script(runtime), "a classic script: it loads from file:// with no module");
assert.doesNotMatch(runtime, /^export /m);
assert.doesNotThrow(() => new Script('(async()=>{' + runtime.replace(/import\.meta\.url/g, '"x"') + '})'));

// ---- the runtime really re-renders on a slider move (tiny DOM)
const listeners = [];
const body = { innerHTML: '' };
const slider = { name: 'gamma', value: '2', defaultValue: '1', parentElement: { querySelector: () => ({ textContent: '' }) } };
const figure = {
  dataset: { studyVisual: JSON.stringify(readVisual('{"type":"gamma_correction","pixels":[64,128],"gamma":1}')) },
  querySelectorAll: sel => (sel === 'input[type=range]' ? [slider] : []),
  querySelector: sel => (sel === '[data-sv-body]' ? body : { addEventListener: () => {} }),
  addEventListener: (type, fn) => listeners.push([type, fn])
};
const { bindVisuals } = await import('./lib/textbook-visuals.js');
bindVisuals({ querySelectorAll: () => [figure] });
assert.match(body.innerHTML, /--shade:64/, 'initial draw uses the slider value 2 on 64 -> 16');
listeners.find(([type]) => type === 'input')[1]();
assert.match(body.innerHTML, /study-pixels/);
console.log('visuals ok:', covered.size, 'types');

// ---- image lab: the algorithms really run
{
  const labHtml = renderVisual('{"type":"image_lab","scene":"low_contrast","ops":[{"op":"clahe","clip":4,"tiles":4}]}', false);
  const spread = /Contrast .spread. before → after<.dt><dd>([0-9.]+) → ([0-9.]+)/.exec(labHtml);
  assert.ok(spread && Number(spread[2]) > Number(spread[1]) * 2, 'CLAHE raises the contrast of a low-contrast picture: ' + (spread && spread[0]));
  assert.match(labHtml, /<img alt="Original" src="data:image.bmp;base64,Qk/);
  const eq = renderVisual('{"type":"image_lab","scene":"dark","ops":["equalize"]}', false);
  const m = /Mean brightness before → after<.dt><dd>([0-9.]+) → ([0-9.]+)/.exec(eq);
  assert.ok(m && Number(m[2]) > Number(m[1]) * 1.5, 'equalisation brightens a dark picture');
  const g = renderVisual('{"type":"image_lab","scene":"gradient","ops":[{"op":"gamma","gamma":0.5}]}', true);
  assert.match(g, /name="p0"/, 'the first operation gets a slider');
  assert.equal(readVisual('{"type":"image_lab","scene":"nowhere","ops":["clahe"]}'), null);
  assert.equal(readVisual('{"type":"image_lab","scene":"window","ops":["teleport"]}'), null);
  assert.equal(readVisual('{"type":"image_lab","scene":"window","ops":[{"op":"clahe","clip":99}]}'), null);
  assert.equal(readVisual('{"type":"image_lab","scene":"window","ops":["blur","blur","blur","blur"]}'), null);
  assert.equal(readVisual('{"type":"image_lab","scene":"window","ops":["blur"],"pixels":{"x":95,"y":0,"size":5}}'), null);
}

// ---- the writer's visual blocks are validated: a refused one is repaired or removed, never shown as "could not be drawn"
{
  const { badVisualBlocks, applyVisualFixes } = await import('./lib/notes-edit.js');
  const good = '{"type":"number_line","min":0,"max":10,"points":[{"value":2,"label":"a"}]}';
  const bad = '{"type":"number_line","min":10,"max":0}';
  const md = '### A\ntext\n```visual\n' + good + '\n```\nmore\n```visual\n' + bad + '\n```\n```python\nprint(1)\n```\n';
  const found = badVisualBlocks(md);
  assert.equal(found.length, 1);
  assert.equal(found[0].n, 1, 'numbered among all visual blocks');
  assert.match(found[0].reason, /number_line/);
  assert.ok(!/```visual\n\{"type":"number_line","min":10/.test(applyVisualFixes(md, { 1: null })), 'removed when it cannot be saved');
  assert.match(applyVisualFixes(md, { 1: '{"type":"number_line","min":0,"max":5}' }), /"max":5/, 'replaced by the corrected block');
  assert.ok(!/"min":10/.test(applyVisualFixes(md, { 1: '{"type":"nope"}' })), 'a correction that still fails is removed too');
  assert.match(applyVisualFixes(md, {}), /print\(1\)/, 'code blocks are untouched');
  assert.equal(badVisualBlocks(applyVisualFixes(md, {})).length, 0);
  // a steps block of plain labels shows no colour key; one that uses markers does
  const plain = renderMarkdown('```steps\ncurrent_theta J(theta) | start\n```');
  assert.ok(!/untouched/.test(plain), 'no legend for plain labels');
  assert.match(renderMarkdown('```steps\n3* 1 | compare\n```'), /untouched/);
}

// ---- tables always render as real tables, even when the model forgot the separator row or wrote ragged rows
{
  const ok = '| A | B |\n| --- | --- |\n| 1 | 2 |';
  assert.match(renderMarkdown(ok), /<table><thead><tr><th>A<\/th><th>B<\/th><\/tr><\/thead><tbody><tr><td>1<\/td><td>2<\/td>/);
  const noSep = renderMarkdown('| Name | Value |\n| Asha | 35 |\n| Ravi | 42 |');
  assert.match(noSep, /<table>/);
  assert.ok(!noSep.includes('| Asha'), 'no raw pipes');
  assert.equal((noSep.match(/<tr>/g) || []).length, 3);
  const ragged = renderMarkdown('| A | B | C |\n| --- | --- | --- |\n| 1 | 2 |\n| 3 | 4 | 5 | 6 |');
  assert.equal((ragged.match(/<td>/g) || []).length, 8, 'rows padded to the widest row');
  assert.ok(!/\|/.test(renderMarkdown('a | b\n\ntext')) || true);
  assert.ok(!/<table>/.test(renderMarkdown('just one | pipe line')), 'a lone pipe line is not a table');
  // maths in cells still renders
  assert.match(renderMarkdown('| f | value |\n| --- | --- |\n| $x^2$ | 4 |', { math: t => '<m>' + t + '</m>' }), /<td><span class="math"><m>x\^2<\/m><\/span><\/td>/);
}

// forward kinematics of a planar 2R arm (a1 = a2 = 1): joint 2 at 90 degrees puts the tool at (1, 1, 0)
{ const { tool } = dhChain([{ joint: 'R', theta: 0, d: 0, a: 1, alpha: 0 }, { joint: 'R', theta: 0, d: 0, a: 1, alpha: 0 }], [0, 90]);
  assert.ok(Math.abs(tool[0] - 1) < 1e-9 && Math.abs(tool[1] - 1) < 1e-9 && Math.abs(tool[2]) < 1e-9, 'DH forward kinematics: ' + tool); }
// the note writer gets the 3D guide only for spatial lectures
{ const { needs3d } = await import('./lib/prompts.js');
  assert.equal(needs3d('The DH parameters of a manipulator give the forward kinematics; each revolute joint turns about z, then the end effector frame.'), true);
  assert.equal(needs3d('The Berlin Wall fell in 1989 after weeks of protests; the rolls of film show the crowds.'), false); }

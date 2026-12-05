/**
 * Visual registry for the interactive textbook. The writer (or the notes assistant) emits a fenced ```visual block holding
 * ONE small JSON object; everything else is done here, by trusted code: validation, maths, layout, SVG, sliders.
 * Model data is never executed: formulas go through `compileExpr` (a tiny parser, no eval), every number is range-checked,
 * every string is escaped.
 *
 * This file is also embedded, as it is, in exported HTML (see `visualRuntime`), so it must stay free of imports and of
 * browser-only globals outside `bindVisuals`. Add a visual = one entry in REG (+ one line in GUIDE).
 *   REG[type] = { label, aliases?, read(input) -> spec|null, controls?(spec) -> [{name,label,min,max,step,value,unit?}],
 *                 body(spec, params, ctx) -> html (re-rendered on every slider move), foot?(spec, ctx) -> static html }
 */
const esc = value => String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const finite = Number.isFinite;
const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));
const fmt = (value, digits = 2) => { const r = Math.round(value * 10 ** digits) / 10 ** digits; return String(Object.is(r, -0) ? 0 : r); };
const text = (value, max = 120) => (typeof value === 'string' && value.length <= max ? value : null);
const label = (value, max = 80) => text(value, max) ?? '';
const nums = (list, { min = 1, max = 200, lo = -1e6, hi = 1e6 } = {}) =>
  Array.isArray(list) && list.length >= min && list.length <= max && list.every(v => finite(v) && v >= lo && v <= hi);
const grid = (rows, { maxRows = 12, maxCols = 12, lo = -1e6, hi = 1e6 } = {}) =>
  Array.isArray(rows) && rows.length > 0 && rows.length <= maxRows && Array.isArray(rows[0]) && rows[0].length > 0 && rows[0].length <= maxCols &&
  rows.every(row => nums(row, { min: rows[0].length, max: rows[0].length, lo, hi }));
const byte = value => Number.isInteger(value) && value >= 0 && value <= 255;
const clampByte = value => clamp(Math.round(value), 0, 255);
const hex2 = value => clampByte(value).toString(16).padStart(2, '0');

// ---------------------------------------------------------------------------------------------------------------------
// Expressions: "a*sin(b*x)+c" -> a function of an environment. No eval, no property access, bounded size.
// ---------------------------------------------------------------------------------------------------------------------
const FUNCTIONS = {
  sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos, atan: Math.atan, sinh: Math.sinh, cosh: Math.cosh,
  tanh: Math.tanh, exp: Math.exp, ln: Math.log, log: Math.log10, log2: Math.log2, sqrt: Math.sqrt, abs: Math.abs, floor: Math.floor,
  ceil: Math.ceil, round: Math.round, sign: Math.sign, min: Math.min, max: Math.max, pow: Math.pow, atan2: Math.atan2
};
const CONSTANTS = { pi: Math.PI, e: Math.E };

export function compileExpr(source, names = []) {
  const src = String(source ?? '').replace(/\s+/g, '').replace(/\*\*/g, '^').replace(/×|·/g, '*');
  if (!src || src.length > 160 || !/^[\w.+\-*/^(),]+$/.test(src)) return null;
  const vars = new Set(names);
  let i = 0, depth = 0;
  const fail = () => { throw new SyntaxError('bad expression'); };
  const peek = () => src[i];
  function expr() {
    let left = term();
    while (peek() === '+' || peek() === '-') { const op = src[i++], right = term(), l = left; left = op === '+' ? env => l(env) + right(env) : env => l(env) - right(env); }
    return left;
  }
  function term() {
    let left = unary();
    for (;;) {
      const c = peek();
      if (c === '*' || c === '/') {
        i++;
        const right = unary(), l = left;
        left = c === '*' ? env => l(env) * right(env) : env => l(env) / right(env);
      } else if (c && (/[A-Za-z(]/.test(c))) { const right = power(), l = left; left = env => l(env) * right(env); } // 2x, 3(x+1)
      else return left;
    }
  }
  function unary() {
    if (peek() === '-') { i++; const v = unary(); return env => -v(env); }
    if (peek() === '+') { i++; return unary(); }
    return power();
  }
  function power() {
    const base = atom();
    if (peek() === '^') { i++; const exponent = unary(); return env => base(env) ** exponent(env); }
    return base;
  }
  function atom() {
    if (++depth > 40) fail();
    try {
      const c = peek();
      if (c === '(') { i++; const v = expr(); if (src[i++] !== ')') fail(); return v; }
      let m = /^\d+(?:\.\d+)?(?:e[+-]?\d+)?/i.exec(src.slice(i));
      if (m && !/^e(?![+-]?\d)/i.test(m[0])) { i += m[0].length; const n = Number(m[0]); return () => n; }
      m = /^[A-Za-z_]\w*/.exec(src.slice(i));
      if (!m) fail();
      const name = m[0];
      i += name.length;
      if (peek() === '(' && Object.hasOwn(FUNCTIONS, name)) {
        i++;
        const args = [];
        if (peek() !== ')') for (;;) { args.push(expr()); if (peek() === ',') { i++; continue; } break; }
        if (src[i++] !== ')') fail();
        const fn = FUNCTIONS[name];
        return env => fn(...args.map(a => a(env)));
      }
      if (vars.has(name)) return env => env[name];
      if (Object.hasOwn(CONSTANTS, name)) { const k = CONSTANTS[name]; return () => k; }
      return fail();
    } finally { depth--; }
  }
  try { const fn = expr(); if (i !== src.length) return null; return fn; } catch { return null; }
}

// ---------------------------------------------------------------------------------------------------------------------
// Small drawing kit (SVG strings). Colours come from CSS variables so the same markup works in light, dark and print.
// ---------------------------------------------------------------------------------------------------------------------
const SERIES = i => 'var(--sv-' + (i % 6 + 1) + ')';
function niceTicks(lo, hi, count = 5) {
  const span = hi - lo || 1, raw = span / count, mag = 10 ** Math.floor(Math.log10(raw)), norm = raw / mag;
  const step = (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag, out = [];
  for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + step * 1e-9 && out.length < 40; v += step) out.push(+v.toFixed(10));
  return out;
}
/** Axes + grid + labels around `draw(sx, sy)`. */
function plot({ xr, yr, xl = '', yl = '', w = 460, h = 280, xt, yt, draw, aria = 'Chart', cat }) {
  const m = { l: 50, r: 14, t: 12, b: xl ? 44 : 32 }, iw = w - m.l - m.r, ih = h - m.t - m.b;
  const sx = v => m.l + (v - xr[0]) / (xr[1] - xr[0] || 1) * iw, sy = v => m.t + ih - (v - yr[0]) / (yr[1] - yr[0] || 1) * ih;
  const xs = cat ? [] : xt || niceTicks(xr[0], xr[1], 6), ys = yt || niceTicks(yr[0], yr[1], 5);
  let s = '<svg class="sv-svg" viewBox="0 0 ' + w + ' ' + h + '" role="img" aria-label="' + esc(aria) + '">';
  for (const v of ys) s += '<line class="sv-grid" x1="' + m.l + '" x2="' + (w - m.r) + '" y1="' + sy(v).toFixed(1) + '" y2="' + sy(v).toFixed(1) + '"/><text class="sv-tick" x="' + (m.l - 6) + '" y="' + (sy(v) + 3.5).toFixed(1) + '" text-anchor="end">' + fmt(v, 3) + '</text>';
  for (const v of xs) s += '<line class="sv-grid" y1="' + m.t + '" y2="' + (h - m.b) + '" x1="' + sx(v).toFixed(1) + '" x2="' + sx(v).toFixed(1) + '"/><text class="sv-tick" y="' + (h - m.b + 15) + '" x="' + sx(v).toFixed(1) + '" text-anchor="middle">' + fmt(v, 3) + '</text>';
  if (xr[0] < 0 && xr[1] > 0) s += '<line class="sv-axis" y1="' + m.t + '" y2="' + (h - m.b) + '" x1="' + sx(0).toFixed(1) + '" x2="' + sx(0).toFixed(1) + '"/>';
  if (yr[0] < 0 && yr[1] > 0) s += '<line class="sv-axis" x1="' + m.l + '" x2="' + (w - m.r) + '" y1="' + sy(0).toFixed(1) + '" y2="' + sy(0).toFixed(1) + '"/>';
  s += '<rect class="sv-frame" x="' + m.l + '" y="' + m.t + '" width="' + iw + '" height="' + ih + '"/>';
  s += draw(sx, sy, { m, iw, ih, w, h });
  if (xl) s += '<text class="sv-label" x="' + (m.l + iw / 2) + '" y="' + (h - 6) + '" text-anchor="middle">' + esc(xl) + '</text>';
  if (yl) s += '<text class="sv-label" transform="translate(13 ' + (m.t + ih / 2) + ') rotate(-90)" text-anchor="middle">' + esc(yl) + '</text>';
  return s + '</svg>';
}
const polyline = (pts, color, extra = '') => '<polyline class="sv-line" fill="none" stroke="' + color + '" ' + extra + ' points="' + pts.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ') + '"/>';
const legend = items => items.length > 1 ? '<div class="sv-legend">' + items.map((name, i) => '<span><i style="background:' + SERIES(i) + '"></i>' + esc(name) + '</span>').join('') + '</div>' : '';
const readout = rows => '<dl class="sv-read">' + rows.map(([k, v]) => '<div><dt>' + esc(k) + '</dt><dd>' + esc(v) + '</dd></div>').join('') + '</dl>';
const matrixHtml = (rows, { name = '', mark = [] } = {}) => '<table class="study-matrix"' + (name ? ' aria-label="' + esc(name) + '"' : '') + '><tbody>' +
  rows.map((row, r) => '<tr>' + row.map((v, c) => '<td' + (mark.some(([a, b]) => a === r && b === c) ? ' class="sv-hit"' : '') + '>' + (typeof v === 'number' ? fmt(v, 3) : esc(v)) + '</td>').join('') + '</tr>').join('') + '</tbody></table>';
const shade = (value, max = 255) => { const v = clampByte(value / max * 255); return 'style="--shade:' + v + ';--ink:' + (v < 135 ? '#fff' : '#000') + '"'; };
const pixels = (list, width, { mark = [], numbers = true } = {}) => '<div class="study-pixels" style="--pixel-columns:' + width + '">' +
  list.map((v, i) => '<span ' + shade(v) + (mark.includes(i) ? ' class="sv-hit"' : '') + '>' + (numbers ? fmt(v, 1) : '') + '</span>').join('') + '</div>';
const math = (ctx, tex, display = false) => (ctx?.math?.(tex, display) ?? null) ?? esc(tex);

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const gaussian = rand => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
const erf = x => { const t = 1 / (1 + 0.3275911 * Math.abs(x)); const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x); return x >= 0 ? y : -y; };
const normalCdf = (x, mu, sd) => 0.5 * (1 + erf((x - mu) / (sd * Math.SQRT2)));
const quantile = (sorted, q) => { const pos = (sorted.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos); return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo); };
const mean = list => list.reduce((a, b) => a + b, 0) / list.length;
const stdev = list => Math.sqrt(list.reduce((a, b) => a + (b - mean(list)) ** 2, 0) / Math.max(1, list.length - 1));

/** A control for a slider: [min, max, value] or {min,max,value,step,label,unit}. */
function readParams(input, { max = 6 } = {}) {
  if (input == null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) return null;
  const out = {};
  for (const [name, def] of Object.entries(input).slice(0, max)) {
    if (!/^[A-Za-z]\w{0,11}$/.test(name) || name in Object.prototype || Object.hasOwn(CONSTANTS, name) || Object.hasOwn(FUNCTIONS, name) || name === 'x' || name === 'y') return null;
    const d = Array.isArray(def) ? { min: def[0], max: def[1], value: def[2] } : def;
    if (!d || !finite(d.min) || !finite(d.max) || d.max <= d.min || !finite(d.value ?? d.min) || Math.abs(d.min) > 1e6 || Math.abs(d.max) > 1e6) return null;
    const value = clamp(d.value ?? d.min, d.min, d.max);
    out[name] = { min: d.min, max: d.max, value, step: finite(d.step) && d.step > 0 ? d.step : (d.max - d.min) / 100, label: label(d.label, 40) || name, unit: label(d.unit, 10) };
  }
  return out;
}
const paramControls = params => Object.entries(params).map(([name, d]) => ({ name, ...d }));

// ---------------------------------------------------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------------------------------------------------
const REG = {};
const define = (type, def) => { REG[type] = { ...def, type }; for (const alias of def.aliases || []) REG[alias] = REG[type]; };

// ---- pixels (image processing) -----------------------------------------------------------------------------------
const PIXEL_PARAMS = {
  brightness_contrast: { alpha: [0, 3, 0.05, 1, 'Contrast multiplier'], beta: [-255, 255, 1, 0, 'Brightness offset'] },
  gamma_correction: { gamma: [0.1, 4, 0.05, 1, 'Gamma'] },
  laplacian_sharpening: { alpha: [0, 3, 0.05, 1, 'Sharpening strength'] }
};
export function transformedPixels(type, list, params) {
  const clampPixel = value => Math.max(0, Math.min(255, Math.round(value)));
  return list.map((pixel, i) => {
    if (type === 'brightness_contrast') return clampPixel(params.alpha * pixel + params.beta);
    if (type === 'gamma_correction') return clampPixel(255 * (pixel / 255) ** params.gamma);
    if (type === 'laplacian_sharpening') {
      const left = list[i - 1] ?? pixel, right = list[i + 1] ?? pixel;
      return clampPixel(pixel - params.alpha * (left - 2 * pixel + right));
    }
    return pixel;
  });
}
const readPixels = (type, input) => {
  if (!nums(input.pixels, { max: 256, lo: 0, hi: 255 }) || !input.pixels.every(Number.isInteger)) return null;
  const n = input.pixels.length;
  const width = input.width ?? (type === 'laplacian_sharpening' ? n : Math.min(n, 8));
  if (!Number.isInteger(width) || width < 1 || width > Math.min(n, 16) || (input.width != null && n % width) || (type === 'laplacian_sharpening' && width !== n)) return null;
  return { pixels: input.pixels, width };
};
for (const type of ['pixel_grid', 'brightness_contrast', 'gamma_correction', 'laplacian_sharpening']) {
  const rules = PIXEL_PARAMS[type] || {};
  define(type, {
    label: { pixel_grid: 'Pixel intensities', brightness_contrast: 'Brightness and contrast', gamma_correction: 'Gamma correction', laplacian_sharpening: 'Laplacian sharpening (one-dimensional example)' }[type],
    aliases: type === 'pixel_grid' ? ['grayscale_grid'] : [],
    read(input) {
      const base = readPixels(type, input);
      if (!base) return null;
      const params = {};
      for (const [name, [min, max, , initial]] of Object.entries(rules)) {
        const value = input[name] ?? initial;
        if (!finite(value) || value < min || value > max) return null;
        params[name] = value;
      }
      return { ...base, params };
    },
    controls: () => Object.entries(rules).map(([name, [min, max, step, , name_]]) => ({ name, label: name_, min, max, step, value: undefined })),
    body(spec, params) {
      if (!Object.keys(rules).length) return pixels(spec.pixels, spec.width);
      const out = transformedPixels(type, spec.pixels, params);
      return '<div class="study-compare"><div><strong>Input</strong>' + pixels(spec.pixels, spec.width) + '</div><div><strong>Output</strong>' +
        '<div data-pixel-output>' + pixels(out, spec.width) + '</div></div></div>' +
        '<p class="study-parameters" data-visual-parameters>' + Object.entries(rules).map(([name, rule]) => rule[4] + ' = ' + fmt(params[name], 3)).join(' · ') + '</p>';
    }
  });
}

define('histogram', {
  label: 'Histogram', aliases: ['image_histogram', 'frequency_distribution'],
  read(input) {
    const title = { xlabel: label(input.xlabel), ylabel: label(input.ylabel) };
    if (Array.isArray(input.frequencies)) {
      if (!nums(input.frequencies, { max: 64, lo: 0 }) || (input.values && (!nums(input.values, { max: 64 }) || input.values.length !== input.frequencies.length))) return null;
      return { labels: (input.values || input.frequencies.map((_, i) => i)).map(v => fmt(v, 3)), counts: input.frequencies, ...title };
    }
    const source = input.pixels || input.data;
    if (!nums(source, { max: 5000 })) return null;
    const bins = input.bins ?? (input.pixels ? 8 : 6);
    if (!Number.isInteger(bins) || bins < 2 || bins > 32) return null;
    const lo = input.pixels ? 0 : Math.min(...source), hi = input.pixels ? 256 : Math.max(...source) + 1e-9, width = (hi - lo) / bins;
    const counts = Array(bins).fill(0);
    for (const v of source) counts[clamp(Math.floor((v - lo) / width), 0, bins - 1)]++;
    return { labels: counts.map((_, i) => fmt(lo + i * width, 2) + '–' + fmt(lo + (i + 1) * width - (input.pixels ? 1 : 0), 2)), counts, ...title };
  },
  body: spec => {
    const peak = Math.max(...spec.counts, 1), n = spec.counts.length;
    return plot({
      xr: [0, n], yr: [0, peak * 1.1], cat: true, xl: spec.xlabel, yl: spec.ylabel || 'Count', aria: 'Histogram',
      draw: (sx, sy, { h, m }) => spec.counts.map((c, i) => '<rect class="sv-bar" fill="' + SERIES(0) + '" x="' + (sx(i) + 1.5).toFixed(1) + '" y="' + sy(c).toFixed(1) + '" width="' + Math.max(1, sx(1) - sx(0) - 3).toFixed(1) + '" height="' + Math.max(0, sy(0) - sy(c)).toFixed(1) + '"/>' +
        '<text class="sv-tick" x="' + (sx(i + 0.5)).toFixed(1) + '" y="' + (sy(c) - 4).toFixed(1) + '" text-anchor="middle">' + fmt(c, 2) + '</text>' +
        '<text class="sv-tick" x="' + sx(i + 0.5).toFixed(1) + '" y="' + (h - m.b + 14) + '" text-anchor="middle">' + esc(spec.labels[i]) + '</text>').join('')
    });
  }
});

// ---- comparisons --------------------------------------------------------------------------------------------------
define('comparison_grid', {
  label: 'Comparison', aliases: ['comparison_cards', 'comparison_card', 'mathematical_comparison', 'statistical_comparison'],
  read(input) {
    const list = input.columns || input.cards;
    if (!Array.isArray(list) || list.length < 2 || list.length > 4) return null;
    const columns = [];
    for (const item of list) {
      if (!item || typeof item.title !== 'string' || item.title.length > 80) return null;
      if (item.matrix != null && !grid(item.matrix, { maxRows: 8, maxCols: 8 })) return null;
      if (item.items != null && (!Array.isArray(item.items) || item.items.length > 8 || !item.items.every(v => text(v, 200)))) return null;
      if (item.formula != null && !text(item.formula, 240)) return null;
      if (item.text != null && !text(item.text, 400)) return null;
      columns.push({ title: item.title, matrix: item.matrix || null, items: item.items || [], formula: item.formula || '', text: item.text || '' });
    }
    return { columns };
  },
  body: (spec, params, ctx) => '<div class="study-compare">' + spec.columns.map(column => '<div class="sv-card"><strong>' + esc(column.title) + '</strong>' +
    (column.matrix ? matrixHtml(column.matrix, { name: column.title + ' matrix' }) : '') +
    (column.text ? '<p>' + esc(column.text) + '</p>' : '') +
    (column.items.length ? '<ul>' + column.items.map(v => '<li>' + esc(v) + '</li>').join('') + '</ul>' : '') +
    (column.formula ? '<p class="math">' + math(ctx, column.formula) + '</p>' : '') + '</div>').join('') + '</div>'
});

// ---- mathematics --------------------------------------------------------------------------------------------------
define('equation_steps', {
  label: 'Step by step', aliases: ['math_block', 'equation'],
  read(input) {
    const list = Array.isArray(input.steps) ? input.steps : input.tex ? [input.tex] : null;
    if (!list || !list.length || list.length > 12) return null;
    const steps = list.map(step => typeof step === 'string' ? { tex: step, note: '' } : { tex: step?.tex, note: step?.note || '' });
    return steps.every(s => text(s.tex, 300) && typeof s.note === 'string' && s.note.length <= 200) ? { steps } : null;
  },
  body: (spec, params, ctx) => '<ol class="sv-steps">' + spec.steps.map(step => '<li><div class="math katex-block">' + math(ctx, step.tex, true) + '</div>' + (step.note ? '<p>' + esc(step.note) + '</p>' : '') + '</li>').join('') + '</ol>'
});

define('matrix', {
  label: 'Matrix', aliases: ['matrix_grid', 'kernel_grid', 'kernel'],
  read: input => grid(input.matrix || input.kernel, { maxRows: 10, maxCols: 10 }) ? { matrix: input.matrix || input.kernel, mark: Array.isArray(input.highlight) ? input.highlight.filter(p => Array.isArray(p) && p.length === 2).slice(0, 20) : [] } : null,
  body: spec => matrixHtml(spec.matrix, { mark: spec.mark })
});

define('matrix_operation', {
  label: 'Matrix operation',
  read(input) {
    const op = ['add', 'subtract', 'multiply', 'hadamard', 'transpose', 'scale', 'determinant'].includes(input.op) ? input.op : null;
    if (!op || !grid(input.a, { maxRows: 5, maxCols: 5 })) return null;
    const a = input.a, needB = ['add', 'subtract', 'multiply', 'hadamard'].includes(op);
    if (needB && !grid(input.b, { maxRows: 5, maxCols: 5 })) return null;
    const b = input.b;
    if (['add', 'subtract', 'hadamard'].includes(op) && (a.length !== b.length || a[0].length !== b[0].length)) return null;
    if (op === 'multiply' && a[0].length !== b.length) return null;
    if (op === 'scale' && !finite(input.k)) return null;
    if (op === 'determinant' && (a.length !== a[0].length || a.length > 3)) return null;
    return { op, a, b: needB ? b : null, k: input.k };
  },
  body(spec) {
    const { op, a, b, k } = spec;
    const sign = { add: '+', subtract: '−', multiply: '×', hadamard: '⊙', transpose: 'ᵀ', scale: '·', determinant: 'det' }[op];
    let result, note = '';
    if (op === 'add') result = a.map((row, r) => row.map((v, c) => v + b[r][c]));
    else if (op === 'subtract') result = a.map((row, r) => row.map((v, c) => v - b[r][c]));
    else if (op === 'hadamard') result = a.map((row, r) => row.map((v, c) => v * b[r][c]));
    else if (op === 'transpose') result = a[0].map((_, c) => a.map(row => row[c]));
    else if (op === 'scale') result = a.map(row => row.map(v => v * k));
    else if (op === 'multiply') {
      result = a.map(row => b[0].map((_, c) => row.reduce((s, v, j) => s + v * b[j][c], 0)));
      note = 'First entry = ' + a[0].map((v, j) => '(' + fmt(v, 3) + ')(' + fmt(b[j][0], 3) + ')').join(' + ') + ' = ' + fmt(result[0][0], 3);
    } else {
      const m = a, det = m.length === 1 ? m[0][0] : m.length === 2 ? m[0][0] * m[1][1] - m[0][1] * m[1][0]
        : m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
      return '<div class="sv-eq">' + matrixHtml(a, { name: 'A' }) + '<span class="sv-op">→ det(A) = ' + fmt(det, 4) + '</span></div>';
    }
    return '<div class="sv-eq">' + matrixHtml(a, { name: 'A' }) + '<span class="sv-op">' + sign + '</span>' + (b ? matrixHtml(b, { name: 'B' }) : op === 'scale' ? '<span class="sv-op">' + fmt(k, 3) + '</span>' : '') +
      '<span class="sv-op">=</span>' + matrixHtml(result, { name: 'Result' }) + '</div>' + (note ? '<p class="study-parameters">' + esc(note) + '</p>' : '');
  }
});

define('function_plot', {
  label: 'Function plot', aliases: ['slider_demo', 'interactive_slider', 'coordinate_plane_function'],
  read(input) {
    const params = readParams(input.params);
    if (!params) return null;
    const fns = (Array.isArray(input.fns) ? input.fns : [input.fn]).filter(Boolean).slice(0, 4);
    if (!fns.length) return null;
    const names = ['x', ...Object.keys(params)];
    const compiled = fns.map(f => typeof f === 'string' ? f : f?.expr);
    if (!compiled.every(f => compileExpr(f, names))) return null;
    const x0 = input.xmin ?? -5, x1 = input.xmax ?? 5;
    if (![x0, x1].every(finite) || x1 <= x0 || Math.abs(x0) > 1e5 || Math.abs(x1) > 1e5) return null;
    if ([input.ymin, input.ymax].some(v => v != null && !finite(v))) return null;
    return { fns: compiled, params, x0, x1, ymin: input.ymin ?? null, ymax: input.ymax ?? null, xlabel: label(input.xlabel) || 'x', ylabel: label(input.ylabel) || 'y' };
  },
  controls: spec => paramControls(spec.params),
  body(spec, params) {
    const names = ['x', ...Object.keys(spec.params)], N = 160, series = [];
    let lo = Infinity, hi = -Infinity;
    for (const src of spec.fns) {
      const fn = compileExpr(src, names), pts = [];
      for (let i = 0; i <= N; i++) {
        const x = spec.x0 + (spec.x1 - spec.x0) * i / N, y = fn({ ...params, x });
        if (finite(y) && Math.abs(y) < 1e9) { pts.push([x, y]); lo = Math.min(lo, y); hi = Math.max(hi, y); } else pts.push(null);
      }
      series.push(pts);
    }
    if (!finite(lo)) { lo = -1; hi = 1; }
    const pad = (hi - lo || 1) * 0.08;
    const yr = [spec.ymin ?? lo - pad, spec.ymax ?? hi + pad];
    const svg = plot({
      xr: [spec.x0, spec.x1], yr, xl: spec.xlabel, yl: spec.ylabel, aria: 'Plot of ' + spec.fns.join(', '),
      draw: (sx, sy, { m, ih }) => series.map((pts, k) => {
        const runs = [];
        let run = [];
        for (const p of pts) { if (p && p[1] >= yr[0] - (yr[1] - yr[0]) && p[1] <= yr[1] + (yr[1] - yr[0])) run.push([sx(p[0]), clamp(sy(p[1]), m.t - 20, m.t + ih + 20)]); else { if (run.length) runs.push(run); run = []; } }
        if (run.length) runs.push(run);
        return runs.map(r => polyline(r, SERIES(k))).join('');
      }).join('')
    });
    return svg + legend(spec.fns.length > 1 ? spec.fns : []) + '<p class="study-parameters">' + spec.fns.map(f => esc(f)).join('   ·   ') + (Object.keys(params).length ? '   with   ' + Object.entries(params).map(([k, v]) => k + ' = ' + fmt(v, 3)).join(', ') : '') + '</p>';
  }
});

define('surface_plot', {
  label: 'Surface (colour map)', aliases: ['surface_plot_3d', 'heatmap'],
  read(input) {
    const params = readParams(input.params, { max: 4 });
    if (!params || !compileExpr(input.fn, ['x', 'y', ...Object.keys(params)])) return null;
    const r = (a, d) => Array.isArray(a) && a.length === 2 && a.every(finite) && a[1] > a[0] && a.every(v => Math.abs(v) < 1e5) ? a : d;
    return { fn: input.fn, params, xr: r(input.xr, [-3, 3]), yr: r(input.yr, [-3, 3]) };
  },
  controls: spec => paramControls(spec.params),
  body(spec, params) {
    const n = 24, fn = compileExpr(spec.fn, ['x', 'y', ...Object.keys(spec.params)]);
    const z = [];
    let lo = Infinity, hi = -Infinity;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const v = fn({ ...params, x: spec.xr[0] + (spec.xr[1] - spec.xr[0]) * (i + .5) / n, y: spec.yr[1] - (spec.yr[1] - spec.yr[0]) * (j + .5) / n });
      z.push(finite(v) ? v : 0); if (finite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
    }
    const cells = z.map((v, k) => { const t = (v - lo) / ((hi - lo) || 1); return '<rect x="' + (k % n) * 10 + '" y="' + Math.floor(k / n) * 10 + '" width="10.5" height="10.5" fill="hsl(' + Math.round(250 - 230 * t) + ' 70% ' + Math.round(30 + 35 * t) + '%)"/>'; }).join('');
    return '<svg class="sv-svg sv-square" viewBox="0 0 240 240" role="img" aria-label="Colour map of ' + esc(spec.fn) + '">' + cells + '</svg>' +
      '<p class="study-parameters">z = ' + esc(spec.fn) + ' · x from ' + fmt(spec.xr[0]) + ' to ' + fmt(spec.xr[1]) + ' · y from ' + fmt(spec.yr[0]) + ' to ' + fmt(spec.yr[1]) + ' · z from ' + fmt(lo, 3) + ' (blue) to ' + fmt(hi, 3) + ' (red)</p>';
  }
});

// ---- 3D: drawn in SVG from a rotatable view (yaw / tilt sliders); the model gives formulas or points, the app computes everything ----
const VIEW3D = [{ name: 'yaw', label: 'Turn', min: -180, max: 180, step: 5, value: -35, unit: '°' }, { name: 'pitch', label: 'Tilt', min: 0, max: 85, step: 5, value: 25, unit: '°' }];
const RESERVED3D = ['yaw', 'pitch', 't', 'z'];
/** Project points of the unit cube [-1,1]^3 (z up) for a view turned by yaw and tilted by pitch: [sx, sy, depth]. */
function projector(yaw, pitch, W, H, scale) {
  const a = yaw * Math.PI / 180, b = pitch * Math.PI / 180, ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b);
  return ([x, y, z]) => {
    const x1 = x * ca - y * sa, y1 = x * sa + y * ca;
    const y2 = y1 * cb - z * sb, z2 = y1 * sb + z * cb;
    return [W / 2 + x1 * scale, H / 2 - z2 * scale, y2];
  };
}
/** The box around the data, its three axes and their ranges. ranges = [[x0,x1],[y0,y1],[z0,z1]] in data units. */
function box3d(P, ranges, names = ['x', 'y', 'z']) {
  const c = [-1, 1];
  let s = '';
  const edge = (p, q, dark) => { const [a, b] = [P(p), P(q)]; s += '<line x1="' + a[0].toFixed(1) + '" y1="' + a[1].toFixed(1) + '" x2="' + b[0].toFixed(1) + '" y2="' + b[1].toFixed(1) + '" stroke="' + (dark ? '#51636d' : '#c4ced3') + '" stroke-width="' + (dark ? 1.4 : 1) + '"/>'; };
  for (const y of c) for (const z of c) edge([-1, y, z], [1, y, z]);
  for (const x of c) for (const z of c) edge([x, -1, z], [x, 1, z]);
  for (const x of c) for (const y of c) edge([x, y, -1], [x, y, 1]);
  edge([-1, -1, -1], [1, -1, -1], true); edge([-1, -1, -1], [-1, 1, -1], true); edge([-1, -1, -1], [-1, -1, 1], true);
  const tag = (p, t, anchor = 'middle') => { const q = P(p); s += '<text class="sv-tick" x="' + q[0].toFixed(1) + '" y="' + q[1].toFixed(1) + '" text-anchor="' + anchor + '">' + esc(t) + '</text>'; };
  tag([1.18, -1, -1], names[0]); tag([-1, 1.18, -1], names[1]); tag([-1, -1, 1.16], names[2]);
  tag([1, -1.12, -1.08], fmt(ranges[0][1], 2)); tag([-1, -1.12, -1.08], fmt(ranges[0][0], 2));
  tag([-1.12, 1, -1.08], fmt(ranges[1][1], 2)); tag([-1.1, -1, 1], fmt(ranges[2][1], 2), 'end'); tag([-1.1, -1, -1], fmt(ranges[2][0], 2), 'end');
  return s;
}
const range3d = (a, d) => (Array.isArray(a) && a.length === 2 && a.every(finite) && a[1] > a[0] && a.every(v => Math.abs(v) < 1e5) ? a : d);
const heat = t => 'hsl(' + Math.round(250 - 230 * t) + ' 70% ' + Math.round(38 + 22 * t) + '%)';

define('surface_3d', {
  label: '3D surface', aliases: ['surface3d', '3d_surface', 'plot_3d', 'graph_3d', 'mesh_3d'],
  read(input) {
    const params = readParams(input.params, { max: 4 });
    if (!params || Object.keys(params).some(k => RESERVED3D.includes(k)) || !compileExpr(input.fn, ['x', 'y', ...Object.keys(params)])) return null;
    return { fn: input.fn, params, xr: range3d(input.xr, [-3, 3]), yr: range3d(input.yr, [-3, 3]), zr: Array.isArray(input.zr) ? range3d(input.zr, null) : null };
  },
  controls: spec => [...VIEW3D, ...paramControls(spec.params)],
  body(spec, params) {
    const n = 22, fn = compileExpr(spec.fn, ['x', 'y', ...Object.keys(spec.params)]);
    const X = i => spec.xr[0] + (spec.xr[1] - spec.xr[0]) * i / n, Y = j => spec.yr[0] + (spec.yr[1] - spec.yr[0]) * j / n;
    const z = [];
    let lo = Infinity, hi = -Infinity;
    for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) { const v = fn({ ...params, x: X(i), y: Y(j) }); z.push(finite(v) ? v : NaN); if (finite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); } }
    if (spec.zr) { lo = spec.zr[0]; hi = spec.zr[1]; }
    if (!finite(lo)) { lo = -1; hi = 1; }
    if (hi - lo < 1e-9) { lo -= 1; hi += 1; }
    const W = 460, H = 360, P = projector(params.yaw ?? -35, params.pitch ?? 25, W, H, 112);
    const at = (i, j) => { const v = z[j * (n + 1) + i]; return [-1 + 2 * i / n, -1 + 2 * j / n, finite(v) ? -1 + 2 * clamp((v - lo) / (hi - lo), -0.05, 1.05) : NaN]; };
    const quads = [];
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const c = [at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)];
      if (c.some(p => !finite(p[2]))) continue;
      const pr = c.map(P), depth = pr.reduce((a, p) => a + p[2], 0) / 4, height = (c.reduce((a, p) => a + p[2], 0) / 4 + 1) / 2;
      quads.push({ pr, depth, height });
    }
    quads.sort((a, b) => b.depth - a.depth); // far first
    let s = '<svg class="sv-svg sv-fit" style="--sv-w:' + W + 'px" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="3D surface of z = ' + esc(spec.fn) + '">' + box3d(P, [spec.xr, spec.yr, [lo, hi]]);
    for (const q of quads) s += '<polygon points="' + q.pr.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ') + '" fill="' + heat(clamp(q.height, 0, 1)) + '" stroke="#1d2b33" stroke-opacity=".35" stroke-width=".6"/>';
    return s + '</svg><p class="study-parameters">z = ' + esc(spec.fn) + ' · x from ' + fmt(spec.xr[0]) + ' to ' + fmt(spec.xr[1]) + ' · y from ' + fmt(spec.yr[0]) + ' to ' + fmt(spec.yr[1]) + ' · z from ' + fmt(lo, 3) + ' (blue) to ' + fmt(hi, 3) + ' (red). Turn and tilt it with the sliders.</p>';
  }
});

define('curve_3d', {
  label: '3D curve', aliases: ['parametric_3d', 'helix', 'path_3d', 'trajectory_3d'],
  read(input) {
    const params = readParams(input.params, { max: 3 });
    if (!params || Object.keys(params).some(k => RESERVED3D.includes(k))) return null;
    const names = ['t', ...Object.keys(params)];
    if (!['x', 'y', 'z'].every(k => compileExpr(input[k], names))) return null;
    return { x: input.x, y: input.y, z: input.z, params, tr: range3d(input.tr, [0, 2 * Math.PI]), names: Array.isArray(input.axes) && input.axes.length === 3 && input.axes.every(a => text(a, 12)) ? input.axes : ['x', 'y', 'z'] };
  },
  controls: spec => [...VIEW3D, ...paramControls(spec.params)],
  body(spec, params) {
    const names = ['t', ...Object.keys(spec.params)], f = ['x', 'y', 'z'].map(k => compileExpr(spec[k], names));
    const pts = [];
    for (let k = 0; k <= 240; k++) { const t = spec.tr[0] + (spec.tr[1] - spec.tr[0]) * k / 240, p = f.map(g => g({ ...params, t })); if (p.every(finite)) pts.push(p); }
    if (pts.length < 2) return '<p class="study-visual-unavailable">The curve has no points in this range.</p>';
    const r = [0, 1, 2].map(d => { let lo = Math.min(...pts.map(p => p[d])), hi = Math.max(...pts.map(p => p[d])); if (hi - lo < 1e-9) { lo -= 1; hi += 1; } return [lo, hi]; });
    const W = 460, H = 360, P = projector(params.yaw ?? -35, params.pitch ?? 25, W, H, 112);
    const unit = p => p.map((v, d) => -1 + 2 * (v - r[d][0]) / (r[d][1] - r[d][0]));
    const pr = pts.map(p => P(unit(p)));
    let s = '<svg class="sv-svg sv-fit" style="--sv-w:' + W + 'px" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="3D curve">' + box3d(P, r, spec.names);
    s += '<polyline fill="none" stroke="' + SERIES(0) + '" stroke-width="2.4" stroke-linejoin="round" points="' + pr.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ') + '"/>';
    s += '<circle cx="' + pr[0][0].toFixed(1) + '" cy="' + pr[0][1].toFixed(1) + '" r="4.5" fill="' + SERIES(2) + '"/><circle cx="' + pr.at(-1)[0].toFixed(1) + '" cy="' + pr.at(-1)[1].toFixed(1) + '" r="4.5" fill="' + SERIES(4) + '"/>';
    return s + '</svg><p class="study-parameters">x = ' + esc(spec.x) + ', y = ' + esc(spec.y) + ', z = ' + esc(spec.z) + ' for t from ' + fmt(spec.tr[0]) + ' (green) to ' + fmt(spec.tr[1]) + ' (red).</p>';
  }
});

define('vectors_3d', {
  label: '3D vectors and frames', aliases: ['vector_3d', 'frames_3d', 'coordinate_frames', 'rotation_3d', 'points_3d', 'scatter_3d'],
  read(input) {
    const v3 = v => v && [v.x, v.y, v.z].every(c => finite(c) && Math.abs(c) < 1e5);
    const vectors = Array.isArray(input.vectors) ? input.vectors : [], points = Array.isArray(input.points) ? input.points : [], frames = Array.isArray(input.frames) ? input.frames : [];
    if (vectors.length + points.length + frames.length < 1 || vectors.length > 12 || points.length > 200 || frames.length > 4) return null;
    if (!vectors.every(v => v3(v) && (v.from == null || v3(v.from)) && text(v.label ?? '', 24) != null)) return null;
    const pt = p => (Array.isArray(p) ? { x: p[0], y: p[1], z: p[2], label: '' } : p);
    if (!points.map(pt).every(p => v3(p) && text(p.label ?? '', 24) != null)) return null;
    const ang = a => a == null || (finite(a) && Math.abs(a) <= 360);
    if (!frames.every(f => f && text(f.label ?? '', 12) != null && ang(f.rx) && ang(f.ry) && ang(f.rz) && (f.order == null || /^[xyz]{1,3}$/i.test(f.order)) && (f.origin == null || v3(f.origin)))) return null;
    return { vectors: vectors.map(v => ({ x: v.x, y: v.y, z: v.z, from: v.from || null, label: v.label || '' })), points: points.map(pt).map(p => ({ x: p.x, y: p.y, z: p.z, label: p.label || '' })),
      frames: frames.map(f => ({ label: f.label || '', rx: f.rx || 0, ry: f.ry || 0, rz: f.rz || 0, order: String(f.order || 'xyz').toLowerCase(), origin: f.origin || null })) };
  },
  controls: () => VIEW3D,
  body(spec, params) {
    // a frame's axes: the unit axes rotated about the FIXED x, y, z axes in the given order (degrees)
    const rot = (p, axis, deg) => { const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), [x, y, z] = p;
      return axis === 'x' ? [x, y * c - z * s, y * s + z * c] : axis === 'y' ? [x * c + z * s, y, -x * s + z * c] : [x * c - y * s, x * s + y * c, z]; };
    const turn = (f, p) => [...f.order].reduce((q, axis) => rot(q, axis, f['r' + axis]), p);
    const all = [[0, 0, 0]];
    for (const v of spec.vectors) { const o = v.from ? [v.from.x, v.from.y, v.from.z] : [0, 0, 0]; all.push(o, [o[0] + v.x, o[1] + v.y, o[2] + v.z]); }
    for (const p of spec.points) all.push([p.x, p.y, p.z]);
    const fl = Math.max(1, ...all.flat().map(Math.abs)) * 0.6; // frame axis length
    for (const f of spec.frames) { const o = f.origin ? [f.origin.x, f.origin.y, f.origin.z] : [0, 0, 0]; for (const e of [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) { const d = turn(f, e); all.push([o[0] + d[0] * fl, o[1] + d[1] * fl, o[2] + d[2] * fl]); } }
    const m = Math.max(1e-9, ...all.flat().map(Math.abs)) * 1.1;
    const W = 460, H = 380, P = projector(params.yaw ?? -35, params.pitch ?? 25, W, H, 118);
    const u = p => p.map(v => v / m);
    let s = '<svg class="sv-svg sv-fit" style="--sv-w:' + W + 'px" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="3D vectors"><defs><marker id="sv-arrow3d" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="context-stroke"/></marker></defs>' + box3d(P, [[-m, m], [-m, m], [-m, m]]);
    const arrow = (a, b, colour, width, label, dash) => { const p = P(u(a)), q = P(u(b));
      s += '<line x1="' + p[0].toFixed(1) + '" y1="' + p[1].toFixed(1) + '" x2="' + q[0].toFixed(1) + '" y2="' + q[1].toFixed(1) + '" stroke="' + colour + '" stroke-width="' + width + '"' + (dash ? ' stroke-dasharray="5 4"' : '') + ' marker-end="url(#sv-arrow3d)"/>';
      if (label) s += '<text class="sv-note" x="' + (q[0] + 5).toFixed(1) + '" y="' + (q[1] - 5).toFixed(1) + '" fill="' + colour + '">' + esc(label) + '</text>'; };
    spec.frames.forEach((f, k) => { const o = f.origin ? [f.origin.x, f.origin.y, f.origin.z] : [0, 0, 0];
      ['x', 'y', 'z'].forEach((name, i) => { const d = turn(f, [[1, 0, 0], [0, 1, 0], [0, 0, 1]][i]); arrow(o, [o[0] + d[0] * fl, o[1] + d[1] * fl, o[2] + d[2] * fl], ['#c2415b', '#3c8d5a', '#2f6db5'][i], 2.2, (f.label ? f.label + '·' : '') + name, k > 0 && false); }); });
    spec.vectors.forEach((v, i) => { const o = v.from ? [v.from.x, v.from.y, v.from.z] : [0, 0, 0]; arrow(o, [o[0] + v.x, o[1] + v.y, o[2] + v.z], SERIES(i + 3), 2.4, v.label); });
    for (const p of spec.points) { const q = P(u([p.x, p.y, p.z])); s += '<circle cx="' + q[0].toFixed(1) + '" cy="' + q[1].toFixed(1) + '" r="4" fill="' + SERIES(1) + '"/>' + (p.label ? '<text class="sv-tick" x="' + (q[0] + 6).toFixed(1) + '" y="' + (q[1] - 5).toFixed(1) + '">' + esc(p.label) + '</text>' : ''); }
    const note = spec.frames.map(f => { const turns = [...f.order].filter(a => f['r' + a]); return (f.label || 'frame') + (turns.length ? ': turned ' + turns.map(a => fmt(f['r' + a]) + '° about ' + a).join(', then ') + ' (fixed axes)' : ': not turned (the reference)'); }).join('; ');
    return s + '</svg>' + (note ? '<p class="study-parameters">' + esc(note) + '. Turn and tilt the view with the sliders.</p>' : '');
  }
});

// A serial robot arm from its DH table (standard convention: Rz(theta) Tz(d) Tx(a) Rx(alpha)). One slider per joint variable
// (theta for a revolute joint, d for a prismatic one); the app does the forward kinematics and draws links, joints and frames.
const deg = v => v * Math.PI / 180;
const matMul = (A, B) => A.map((row, i) => row.map((_, j) => row.reduce((s, _v, k) => s + A[i][k] * B[k][j], 0)));
const dhMatrix = (theta, d, a, alpha) => { const ct = Math.cos(theta), st = Math.sin(theta), ca = Math.cos(alpha), sa = Math.sin(alpha);
  return [[ct, -st * ca, st * sa, a * ct], [st, ct * ca, -ct * sa, a * st], [0, sa, ca, d], [0, 0, 0, 1]]; };
/** Frame origins (and the point after the d step) of a DH chain for joint values q. Pure; exported for tests. */
export function dhChain(dh, q) {
  let T = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
  const frames = [T];
  const elbows = [];
  dh.forEach((j, i) => {
    const theta = deg(j.joint === 'R' ? q[i] : j.theta), d = j.joint === 'P' ? q[i] : j.d;
    elbows.push(matMul(T, dhMatrix(theta, d, 0, 0)).map(r => r[3]).slice(0, 3)); // after the turn and the slide along z
    T = matMul(T, dhMatrix(theta, d, j.a, deg(j.alpha)));
    frames.push(T);
  });
  return { frames, elbows, tool: T.map(r => r[3]).slice(0, 3) };
}
define('arm_3d', {
  label: '3D robot arm', aliases: ['dh_arm', 'robot_arm_3d', 'serial_arm', 'manipulator_3d', 'dh_table'],
  read(input) {
    const rows = Array.isArray(input.dh) ? input.dh : Array.isArray(input.joints) ? input.joints : null;
    if (!rows || rows.length < 1 || rows.length > 7) return null;
    const num = (v, lim) => (v == null ? 0 : finite(v) && Math.abs(v) <= lim ? v : NaN);
    const dh = rows.map((r, i) => {
      const joint = /^p/i.test(String(r?.joint ?? r?.type ?? 'R')) ? 'P' : 'R';
      const row = { joint, theta: num(r?.theta, 360), d: num(r?.d, 1e4), a: num(r?.a, 1e4), alpha: num(r?.alpha, 360), label: label(r?.label, 24) || (joint + (i + 1)) };
      const reach = Math.max(1, Math.abs(row.a), Math.abs(row.d));
      const range = Array.isArray(r?.range) && r.range.length === 2 && r.range.every(finite) && r.range[1] > r.range[0] ? r.range : joint === 'R' ? [-180, 180] : [0, 2 * reach];
      return { ...row, range, start: clamp(finite(r?.q) ? r.q : joint === 'R' ? row.theta : row.d, range[0], range[1]) };
    });
    return dh.every(r => [r.theta, r.d, r.a, r.alpha].every(finite)) ? { dh, tool: label(input.tool, 24) || 'Tool' } : null;
  },
  controls: spec => [...VIEW3D, ...spec.dh.map((j, i) => ({ name: 'q' + (i + 1), label: j.label + (j.joint === 'R' ? ' θ' : ' d'), min: j.range[0], max: j.range[1], step: j.joint === 'R' ? 5 : (j.range[1] - j.range[0]) / 50, value: j.start, unit: j.joint === 'R' ? '°' : '' }))],
  body(spec, params) {
    const q = spec.dh.map((j, i) => params['q' + (i + 1)] ?? j.start);
    const { frames, elbows, tool } = dhChain(spec.dh, q);
    // the view is sized to the arm's full reach, so it does not jump while a slider moves
    const reach = spec.dh.reduce((s, j) => s + Math.abs(j.a) + Math.max(Math.abs(j.d), j.joint === 'P' ? Math.max(Math.abs(j.range[0]), Math.abs(j.range[1])) : 0), 0) || 1;
    // the base sits low in the box (arms mostly reach up and out), so the arm fills the view
    const m = reach * 0.8;
    const W = 480, H = 400, P = projector(params.yaw ?? -35, params.pitch ?? 25, W, H, 120);
    const u = p => P([p[0] / m, p[1] / m, (p[2] - m * 0.5) / m]);
    let labels = ''; // drawn last, so no joint or link covers them
    let s = '<svg class="sv-svg sv-fit" style="--sv-w:' + W + 'px" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="3D robot arm"><defs><marker id="sv-arrow-arm" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="context-stroke"/></marker></defs>' + box3d(P, [[-m, m], [-m, m], [-m * 0.5, m * 1.5]]);
    const line = (a, b, colour, w, extra = '') => { const p = u(a), r = u(b); s += '<line x1="' + p[0].toFixed(1) + '" y1="' + p[1].toFixed(1) + '" x2="' + r[0].toFixed(1) + '" y2="' + r[1].toFixed(1) + '" stroke="' + colour + '" stroke-width="' + w + '" stroke-linecap="round"' + extra + '/>'; };
    // links: origin of frame i -> after its d slide -> origin of frame i+1
    spec.dh.forEach((_, i) => { const o = frames[i].map(r => r[3]).slice(0, 3); line(o, elbows[i], '#51636d', 7); line(elbows[i], frames[i + 1].map(r => r[3]).slice(0, 3), '#51636d', 7); });
    // small axes of every frame (x red, y green, z blue) and the joints
    const axis = m * 0.16;
    frames.forEach((T, i) => { const o = T.map(r => r[3]).slice(0, 3);
      [0, 1, 2].forEach(c => line(o, [o[0] + T[0][c] * axis, o[1] + T[1][c] * axis, o[2] + T[2][c] * axis], ['#c2415b', '#3c8d5a', '#2f6db5'][c], 1.8, ' marker-end="url(#sv-arrow-arm)"'));
      if (i < spec.dh.length) { const p = u(o), j = spec.dh[i];
        s += j.joint === 'R' ? '<circle cx="' + p[0].toFixed(1) + '" cy="' + p[1].toFixed(1) + '" r="8" fill="' + SERIES(1) + '" stroke="#15222c" stroke-width="1.5"/>'
          : '<rect x="' + (p[0] - 8).toFixed(1) + '" y="' + (p[1] - 8).toFixed(1) + '" width="16" height="16" fill="' + SERIES(3) + '" stroke="#15222c" stroke-width="1.5"/>';
        labels += '<text class="sv-tick" x="' + (p[0] + 11).toFixed(1) + '" y="' + (p[1] - 9).toFixed(1) + '" paint-order="stroke" stroke="#fff" stroke-width="3">' + esc(j.label) + '</text>'; } });
    const e = u(tool);
    s += '<circle cx="' + e[0].toFixed(1) + '" cy="' + e[1].toFixed(1) + '" r="6" fill="' + SERIES(4) + '"/>' + labels + '<text class="sv-note" x="' + (e[0] + 9).toFixed(1) + '" y="' + (e[1] + 4).toFixed(1) + '" paint-order="stroke" stroke="#fff" stroke-width="3">' + esc(spec.tool) + '</text>';
    const vals = spec.dh.map((j, i) => j.label + ' = ' + fmt(q[i], 1) + (j.joint === 'R' ? '°' : '')).join(', ');
    return s + '</svg><p class="study-parameters">' + esc(vals) + ' → ' + esc(spec.tool) + ' at (' + tool.map(v => fmt(v, 2)).join(', ') + '). Round joints turn (revolute), square ones slide (prismatic); frame axes x red, y green, z blue.</p>';
  }
});

// Solids for shapes and WORKSPACES: box (Cartesian), hollow cylinder (cylindrical), cone, spherical shell (spherical / articulated),
// with an optional sweep angle for a partial workspace. Flat-shaded faces drawn far to near.
const MESH_N = 28;
function solidFaces(sh) {
  const [cx, cy, cz] = sh.at, faces = [];
  const ring = (r, z, a0, a1) => Array.from({ length: MESH_N + 1 }, (_, k) => { const t = deg(a0 + (a1 - a0) * k / MESH_N); return [cx + r * Math.cos(t), cy + r * Math.sin(t), cz + z]; });
  if (sh.kind === 'box') {
    const [x, y, z] = sh.size.map(v => v / 2), c = (i, j, k) => [cx + i * x, cy + j * y, cz + k * z + z];
    faces.push([c(-1, -1, -1), c(1, -1, -1), c(1, 1, -1), c(-1, 1, -1)], [c(-1, -1, 1), c(1, -1, 1), c(1, 1, 1), c(-1, 1, 1)],
      [c(-1, -1, -1), c(1, -1, -1), c(1, -1, 1), c(-1, -1, 1)], [c(-1, 1, -1), c(1, 1, -1), c(1, 1, 1), c(-1, 1, 1)],
      [c(-1, -1, -1), c(-1, 1, -1), c(-1, 1, 1), c(-1, -1, 1)], [c(1, -1, -1), c(1, 1, -1), c(1, 1, 1), c(1, -1, 1)]);
  } else if (sh.kind === 'sphere') {
    const lat = 12, a0 = 0, a1 = sh.sweep;
    const pt = (i, k, r) => { const ph = -Math.PI / 2 + Math.PI * i / lat, t = deg(a0 + (a1 - a0) * k / MESH_N); return [cx + r * Math.cos(ph) * Math.cos(t), cy + r * Math.cos(ph) * Math.sin(t), cz + r * Math.sin(ph)]; };
    for (const r of sh.inner ? [sh.r, sh.inner] : [sh.r]) for (let i = 0; i < lat; i++) for (let k = 0; k < MESH_N; k++) faces.push([pt(i, k, r), pt(i, k + 1, r), pt(i + 1, k + 1, r), pt(i + 1, k, r)]);
  } else { // cylinder or cone: radius r at the bottom, r2 at the top
    const r2 = sh.kind === 'cone' ? sh.r2 : sh.r, h = sh.h, inner = sh.inner;
    const b = ring(sh.r, 0, 0, sh.sweep), t = ring(r2, h, 0, sh.sweep);
    const ib = inner ? ring(inner, 0, 0, sh.sweep) : null, it = inner ? ring(sh.kind === 'cone' ? inner * (r2 / sh.r || 0) : inner, h, 0, sh.sweep) : null;
    for (let k = 0; k < MESH_N; k++) {
      faces.push([b[k], b[k + 1], t[k + 1], t[k]]);
      if (inner) faces.push([ib[k], ib[k + 1], it[k + 1], it[k]]);
      const cb = [cx, cy, cz], ct = [cx, cy, cz + h];
      faces.push(inner ? [b[k], b[k + 1], ib[k + 1], ib[k]] : [b[k], b[k + 1], cb]);
      if (r2 > 0) faces.push(inner ? [t[k], t[k + 1], it[k + 1], it[k]] : [t[k], t[k + 1], ct]);
    }
    if (sh.sweep < 360) for (const k of [0, MESH_N]) faces.push(inner ? [ib[k], b[k], t[k], it[k]] : [[cx, cy, cz], b[k], t[k], [cx, cy, cz + h]]);
  }
  return faces;
}
define('solid_3d', {
  label: '3D shapes', aliases: ['shape_3d', 'solids_3d', 'workspace_3d', 'work_envelope', 'volume_3d'],
  read(input) {
    const list = Array.isArray(input.shapes) ? input.shapes : input.kind ? [input] : null;
    if (!list || !list.length || list.length > 6) return null;
    const pos = v => finite(v) && v > 0 && v < 1e5;
    const shapes = list.map(sh => {
      const kind = String(sh?.kind || '').toLowerCase().replace(/^cuboid|^cube$/, 'box');
      const at = Array.isArray(sh?.at) && sh.at.length === 3 && sh.at.every(v => finite(v) && Math.abs(v) < 1e5) ? sh.at : [0, 0, 0];
      const sweep = sh?.sweep == null ? 360 : finite(sh.sweep) && sh.sweep >= 10 && sh.sweep <= 360 ? sh.sweep : NaN;
      const common = { kind, at, sweep, label: label(sh?.label, 30) };
      if (kind === 'box') { const size = Array.isArray(sh.size) ? sh.size : [sh.x, sh.y, sh.z]; return size.length === 3 && size.every(pos) ? { ...common, size } : null; }
      if (kind === 'sphere') return pos(sh.r) && (sh.inner == null || (pos(sh.inner) && sh.inner < sh.r)) && finite(sweep) ? { ...common, r: sh.r, inner: sh.inner || 0 } : null;
      if (kind === 'cylinder' || kind === 'cone') return pos(sh.r) && pos(sh.h) && (sh.inner == null || (pos(sh.inner) && sh.inner < sh.r)) && (sh.r2 == null || (finite(sh.r2) && sh.r2 >= 0 && sh.r2 < 1e5)) && finite(sweep)
        ? { ...common, r: sh.r, h: sh.h, inner: sh.inner || 0, r2: kind === 'cone' ? sh.r2 || 0 : sh.r } : null;
      return null;
    });
    return shapes.every(Boolean) ? { shapes } : null;
  },
  controls: () => VIEW3D,
  body(spec, params) {
    const all = spec.shapes.map(sh => ({ sh, faces: solidFaces(sh) }));
    const pts = all.flatMap(x => x.faces.flat());
    const lo = [0, 1, 2].map(d => Math.min(...pts.map(p => p[d]))), hi = [0, 1, 2].map(d => Math.max(...pts.map(p => p[d])));
    const c = lo.map((v, d) => (v + hi[d]) / 2), m = Math.max(1e-9, ...hi.map((v, d) => (v - lo[d]) / 2)) * 1.08;
    const W = 480, H = 400, P = projector(params.yaw ?? -35, params.pitch ?? 25, W, H, 125);
    const u = p => P(p.map((v, d) => (v - c[d]) / m));
    const light = [0.35, -0.45, 0.82];
    const polys = [];
    all.forEach(({ faces }, i) => faces.forEach(f => {
      const pr = f.map(u), depth = pr.reduce((s, p) => s + p[2], 0) / pr.length;
      const [a, b, q] = f, n = [(b[1] - a[1]) * (q[2] - a[2]) - (b[2] - a[2]) * (q[1] - a[1]), (b[2] - a[2]) * (q[0] - a[0]) - (b[0] - a[0]) * (q[2] - a[2]), (b[0] - a[0]) * (q[1] - a[1]) - (b[1] - a[1]) * (q[0] - a[0])];
      const len = Math.hypot(...n) || 1, shade = Math.abs(n.reduce((s, v, k) => s + v * light[k], 0) / len);
      polys.push({ pr, depth, i, shade });
    }));
    polys.sort((a, b) => b.depth - a.depth);
    let s = '<svg class="sv-svg sv-fit" style="--sv-w:' + W + 'px" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="3D shapes">' + box3d(P, [[lo[0], hi[0]], [lo[1], hi[1]], [lo[2], hi[2]]]);
    for (const p of polys) s += '<polygon points="' + p.pr.map(q => q[0].toFixed(1) + ',' + q[1].toFixed(1)).join(' ') + '" fill="' + SERIES(p.i) + '" fill-opacity="' + (0.35 + 0.4 * p.shade).toFixed(2) + '" stroke="' + SERIES(p.i) + '" stroke-opacity=".55" stroke-width=".6"/>';
    spec.shapes.forEach((sh, i) => { if (!sh.label) return; const top = sh.kind === 'box' ? [sh.at[0], sh.at[1], sh.at[2] + sh.size[2]] : sh.kind === 'sphere' ? [sh.at[0], sh.at[1], sh.at[2] + sh.r] : [sh.at[0], sh.at[1], sh.at[2] + sh.h];
      const p = u(top); s += '<text class="sv-note" x="' + p[0].toFixed(1) + '" y="' + (p[1] - 8).toFixed(1) + '" text-anchor="middle" fill="' + SERIES(i) + '">' + esc(sh.label) + '</text>'; });
    const describe = sh => (sh.label ? sh.label + ': ' : '') + (sh.kind === 'box' ? 'box ' + sh.size.map(v => fmt(v)).join(' × ') : sh.kind === 'sphere' ? (sh.inner ? 'spherical shell, radius ' + fmt(sh.inner) + ' to ' + fmt(sh.r) : 'sphere, radius ' + fmt(sh.r))
      : (sh.kind === 'cone' ? 'cone' : sh.inner ? 'hollow cylinder' : 'cylinder') + ', radius ' + (sh.inner ? fmt(sh.inner) + ' to ' : '') + fmt(sh.r) + ', height ' + fmt(sh.h)) + (sh.sweep < 360 ? ', swept ' + fmt(sh.sweep) + '°' : '');
    return s + '</svg><p class="study-parameters">' + esc(spec.shapes.map(describe).join('; ')) + '. Turn and tilt the view with the sliders.</p>';
  }
});

define('numerical_calculator', {
  label: 'Calculator', aliases: ['calculator'],
  read(input) {
    const params = readParams(input.vars || input.params);
    if (!params || !Object.keys(params).length || !compileExpr(input.expr, Object.keys(params))) return null;
    return { expr: input.expr, params, result: label(input.result) || 'Result', unit: label(input.unit, 12) };
  },
  controls: spec => paramControls(spec.params),
  body(spec, params) {
    const value = compileExpr(spec.expr, Object.keys(spec.params))(params);
    return readout([...Object.entries(params).map(([k, v]) => [spec.params[k].label, fmt(v, 3) + (spec.params[k].unit ? ' ' + spec.params[k].unit : '')]), [spec.result + ' = ' + spec.expr, finite(value) ? fmt(value, 4) + (spec.unit ? ' ' + spec.unit : '') : 'undefined']]);
  }
});

define('coordinate_plane', {
  label: 'Coordinate plane', aliases: ['number_line_plane'],
  read(input) {
    const points = input.points ?? [], lines = input.lines ?? [];
    if (!Array.isArray(points) || points.length > 30 || !points.every(p => p && finite(p.x) && finite(p.y) && Math.abs(p.x) < 1e5 && Math.abs(p.y) < 1e5)) return null;
    if (!Array.isArray(lines) || lines.length > 12 || !lines.every(l => l && [l.x1, l.y1, l.x2, l.y2].every(finite))) return null;
    const xs = [...points.map(p => p.x), ...lines.flatMap(l => [l.x1, l.x2])], ys = [...points.map(p => p.y), ...lines.flatMap(l => [l.y1, l.y2])];
    if (!xs.length) return null;
    const range = (arr, given) => Array.isArray(given) && given.length === 2 && given.every(finite) && given[1] > given[0] ? given : [Math.min(0, ...arr) - 1, Math.max(0, ...arr) + 1];
    return { points: points.map(p => ({ x: p.x, y: p.y, label: label(p.label, 30) })), lines, xr: range(xs, input.xr), yr: range(ys, input.yr) };
  },
  body: spec => plot({
    xr: spec.xr, yr: spec.yr, xl: 'x', yl: 'y', aria: 'Coordinate plane',
    draw: (sx, sy) => spec.lines.map((l, i) => '<line class="sv-line" stroke="' + SERIES(i + 1) + '" x1="' + sx(l.x1).toFixed(1) + '" y1="' + sy(l.y1).toFixed(1) + '" x2="' + sx(l.x2).toFixed(1) + '" y2="' + sy(l.y2).toFixed(1) + '"/>').join('') +
      spec.points.map(p => '<circle cx="' + sx(p.x).toFixed(1) + '" cy="' + sy(p.y).toFixed(1) + '" r="4.5" fill="' + SERIES(0) + '"/>' + (p.label ? '<text class="sv-note" x="' + (sx(p.x) + 8).toFixed(1) + '" y="' + (sy(p.y) - 6).toFixed(1) + '">' + esc(p.label) + '</text>' : '')).join('')
  })
});

define('number_line', {
  label: 'Number line',
  read(input) {
    if (![input.min, input.max].every(finite) || input.max <= input.min) return null;
    const points = input.points ?? [], intervals = input.intervals ?? [];
    if (!Array.isArray(points) || points.length > 20 || !points.every(p => p && finite(p.value))) return null;
    if (!Array.isArray(intervals) || intervals.length > 6 || !intervals.every(v => v && finite(v.from) && finite(v.to))) return null;
    return { min: input.min, max: input.max, points: points.map(p => ({ value: p.value, label: label(p.label, 30) })), intervals };
  },
  body(spec) {
    const w = 520, h = 90, x = v => 24 + (v - spec.min) / (spec.max - spec.min) * (w - 48);
    // Labels that would touch go on higher lanes, so close points (0, 1, 2) never print over each other.
    const lane = [], ends = [];
    spec.points.map((p, i) => i).sort((a, b) => spec.points[a].value - spec.points[b].value).forEach(i => {
      const px = x(clamp(spec.points[i].value, spec.min, spec.max)), half = String(spec.points[i].label || fmt(spec.points[i].value, 3)).length * 3.6 + 4;
      let l = 0;
      while (ends[l] != null && ends[l] > px - half) l++;
      ends[l] = px + half; lane[i] = l;
    });
    const up = 16 * Math.max(0, ...lane);
    let s = '<svg class="sv-svg" viewBox="0 ' + (-up) + ' ' + w + ' ' + (h + up) + '" role="img" aria-label="Number line"><line class="sv-axis" x1="24" x2="' + (w - 24) + '" y1="52" y2="52"/>';
    for (const v of niceTicks(spec.min, spec.max, 10)) s += '<line class="sv-axis" x1="' + x(v) + '" x2="' + x(v) + '" y1="47" y2="57"/><text class="sv-tick" x="' + x(v) + '" y="73" text-anchor="middle">' + fmt(v, 3) + '</text>';
    spec.intervals.forEach((v, i) => { s += '<line class="sv-line" stroke="' + SERIES(i + 1) + '" stroke-width="6" x1="' + x(clamp(v.from, spec.min, spec.max)) + '" x2="' + x(clamp(v.to, spec.min, spec.max)) + '" y1="52" y2="52" opacity=".55"/>'; });
    for (const [i, p] of spec.points.entries()) s += '<circle cx="' + x(clamp(p.value, spec.min, spec.max)) + '" cy="52" r="5" fill="' + SERIES(0) + '"/><text class="sv-note" x="' + x(clamp(p.value, spec.min, spec.max)) + '" y="' + (36 - 16 * lane[i]) + '" text-anchor="middle">' + esc(p.label || fmt(p.value, 3)) + '</text>';
    return s + '</svg>';
  }
});

define('vector_diagram', {
  label: 'Vectors', aliases: ['vector'],
  read(input) {
    const vectors = input.vectors;
    if (!Array.isArray(vectors) || !vectors.length || vectors.length > 6 || !vectors.every(v => v && finite(v.x) && finite(v.y) && Math.abs(v.x) < 1e5 && Math.abs(v.y) < 1e5)) return null;
    return { vectors: vectors.map(v => ({ x: v.x, y: v.y, label: label(v.label, 20) })), sum: input.sum === true || input.show_sum === true };
  },
  body(spec) {
    const all = spec.sum ? [...spec.vectors, { x: spec.vectors.reduce((a, v) => a + v.x, 0), y: spec.vectors.reduce((a, v) => a + v.y, 0), label: 'sum', dashed: true }] : spec.vectors;
    const ext = Math.max(1, ...all.flatMap(v => [Math.abs(v.x), Math.abs(v.y)])) * 1.2;
    return plot({
      xr: [-ext, ext], yr: [-ext, ext], aria: 'Vector diagram',
      draw: (sx, sy) => '<defs><marker id="sv-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="context-stroke"/></marker></defs>' +
        all.map((v, i) => '<line class="sv-line" ' + (v.dashed ? 'stroke-dasharray="6 4" ' : '') + 'stroke="' + SERIES(v.dashed ? 4 : i) + '" marker-end="url(#sv-arrow)" x1="' + sx(0).toFixed(1) + '" y1="' + sy(0).toFixed(1) + '" x2="' + sx(v.x).toFixed(1) + '" y2="' + sy(v.y).toFixed(1) + '"/>' +
          '<text class="sv-note" x="' + (sx(v.x) + 6).toFixed(1) + '" y="' + (sy(v.y) - 6).toFixed(1) + '">' + esc((v.label || 'v' + (i + 1)) + ' (' + fmt(v.x, 2) + ', ' + fmt(v.y, 2) + ')') + '</text>').join('')
    });
  }
});

define('vector_decomposition', {
  label: 'Vector components', aliases: ['force_components'],
  read: input => finite(input.magnitude) && input.magnitude > 0 && input.magnitude <= 1e5 && finite(input.angle ?? 30) ? { magnitude: input.magnitude, angle: input.angle ?? 30, unit: label(input.unit, 10), name: label(input.label, 12) || 'F' } : null,
  controls: spec => [{ name: 'magnitude', label: 'Magnitude', min: 0, max: spec.magnitude * 2, step: spec.magnitude / 50, value: spec.magnitude, unit: spec.unit }, { name: 'angle', label: 'Angle', min: 0, max: 360, step: 1, value: spec.angle, unit: '°' }],
  body(spec, params) {
    const rad = params.angle * Math.PI / 180, x = params.magnitude * Math.cos(rad), y = params.magnitude * Math.sin(rad), ext = spec.magnitude * 2.1;
    const svg = plot({
      xr: [-ext, ext], yr: [-ext, ext], aria: 'Vector components',
      draw: (sx, sy) => '<defs><marker id="sv-arrow2" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="context-stroke"/></marker></defs>' +
        '<line class="sv-line" stroke-dasharray="5 4" stroke="' + SERIES(2) + '" x1="' + sx(0) + '" y1="' + sy(0) + '" x2="' + sx(x) + '" y2="' + sy(0) + '"/><line class="sv-line" stroke-dasharray="5 4" stroke="' + SERIES(1) + '" x1="' + sx(x) + '" y1="' + sy(0) + '" x2="' + sx(x) + '" y2="' + sy(y) + '"/>' +
        '<line class="sv-line" stroke="' + SERIES(0) + '" marker-end="url(#sv-arrow2)" x1="' + sx(0) + '" y1="' + sy(0) + '" x2="' + sx(x) + '" y2="' + sy(y) + '"/>'
    });
    const u = spec.unit ? ' ' + spec.unit : '';
    return svg + readout([[spec.name + 'x = ' + spec.name + ' cos θ', fmt(x, 3) + u], [spec.name + 'y = ' + spec.name + ' sin θ', fmt(y, 3) + u], ['Check √(x²+y²)', fmt(Math.hypot(x, y), 3) + u]]);
  }
});

// ---- statistics ---------------------------------------------------------------------------------------------------
const readSeries = input => {
  const list = Array.isArray(input.series) ? input.series : Array.isArray(input.values) ? [{ name: label(input.name) || '', values: input.values }] : null;
  if (!list || !list.length || list.length > 4 || !list.every(s => s && nums(s.values, { max: 60 }) && s.values.length === list[0].values.length)) return null;
  return list.map(s => ({ name: label(s.name, 30), values: s.values }));
};
const categories = (input, n) => Array.isArray(input.labels) && input.labels.length === n && input.labels.every(v => text(String(v), 30) != null) ? input.labels.map(String) : Array.from({ length: n }, (_, i) => String(i + 1));

define('bar_chart', {
  label: 'Bar chart',
  read(input) {
    const series = readSeries(input);
    return series ? { series, labels: categories(input, series[0].values.length), xlabel: label(input.xlabel), ylabel: label(input.ylabel) } : null;
  },
  body(spec) {
    const n = spec.labels.length, k = spec.series.length, all = spec.series.flatMap(s => s.values);
    const lo = Math.min(0, ...all), hi = Math.max(0, ...all), pad = (hi - lo || 1) * 0.1;
    return plot({
      xr: [0, n], yr: [lo < 0 ? lo - pad : 0, hi + pad], cat: true, xl: spec.xlabel, yl: spec.ylabel, aria: 'Bar chart',
      draw: (sx, sy, { h, m }) => spec.labels.map((name, i) => '<text class="sv-tick" x="' + sx(i + 0.5).toFixed(1) + '" y="' + (h - m.b + 14) + '" text-anchor="middle">' + esc(name) + '</text>').join('') +
        spec.series.map((s, j) => s.values.map((v, i) => { const bw = (sx(1) - sx(0)) * 0.8 / k; return '<rect class="sv-bar" fill="' + SERIES(j) + '" x="' + (sx(i + 0.1) + j * bw).toFixed(1) + '" y="' + Math.min(sy(v), sy(0)).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.abs(sy(v) - sy(0)).toFixed(1) + '"/>'; }).join('')).join('')
    }) + legend(spec.series.map(s => s.name).filter(Boolean));
  }
});

define('line_chart', {
  label: 'Line chart',
  read(input) {
    const series = readSeries(input);
    if (!series) return null;
    const x = input.x ?? null;
    if (x && (!nums(x, { max: 60 }) || x.length !== series[0].values.length)) return null;
    return { series, x, labels: categories(input, series[0].values.length), xlabel: label(input.xlabel), ylabel: label(input.ylabel) };
  },
  body(spec) {
    const xs = spec.x || spec.series[0].values.map((_, i) => i), all = spec.series.flatMap(s => s.values);
    const lo = Math.min(...all), hi = Math.max(...all), pad = (hi - lo || 1) * 0.1;
    return plot({
      xr: [Math.min(...xs), Math.max(...xs) || 1], yr: [lo - pad, hi + pad], xl: spec.xlabel, yl: spec.ylabel, aria: 'Line chart', xt: spec.x ? undefined : xs,
      draw: (sx, sy) => spec.series.map((s, j) => polyline(s.values.map((v, i) => [sx(xs[i]), sy(v)]), SERIES(j)) + s.values.map((v, i) => '<circle cx="' + sx(xs[i]).toFixed(1) + '" cy="' + sy(v).toFixed(1) + '" r="3" fill="' + SERIES(j) + '"/>').join('')).join('')
    }) + legend(spec.series.map(s => s.name).filter(Boolean));
  }
});

define('scatter_plot', {
  label: 'Scatter plot', aliases: ['correlation_plot', 'scatter'],
  read(input) {
    if (input.r != null) { // generated cloud with a chosen correlation
      return finite(input.r) && Math.abs(input.r) <= 1 ? { generated: true, r: input.r, n: 40, xlabel: label(input.xlabel) || 'x', ylabel: label(input.ylabel) || 'y' } : null;
    }
    const points = input.points;
    if (!Array.isArray(points) || points.length < 2 || points.length > 200 || !points.every(p => Array.isArray(p) && p.length === 2 && p.every(finite) && p.every(v => Math.abs(v) < 1e6))) return null;
    return { points, fit: input.fit !== false, xlabel: label(input.xlabel) || 'x', ylabel: label(input.ylabel) || 'y' };
  },
  controls: spec => spec.generated ? [{ name: 'r', label: 'Correlation r', min: -1, max: 1, step: 0.05, value: spec.r }] : [],
  body(spec, params) {
    let pts = spec.points;
    if (spec.generated) {
      const rand = mulberry32(7), r = params.r;
      pts = Array.from({ length: spec.n }, () => { const a = gaussian(rand), b = gaussian(rand); return [a, r * a + Math.sqrt(1 - r * r) * b]; });
    }
    const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]), mx = mean(xs), my = mean(ys);
    const sxx = xs.reduce((a, v) => a + (v - mx) ** 2, 0), syy = ys.reduce((a, v) => a + (v - my) ** 2, 0), sxy = xs.reduce((a, v, i) => a + (v - mx) * (ys[i] - my), 0);
    const slope = sxx ? sxy / sxx : 0, icpt = my - slope * mx, r = sxx && syy ? sxy / Math.sqrt(sxx * syy) : 0;
    const pad = a => { const lo = Math.min(...a), hi = Math.max(...a), p = (hi - lo || 1) * 0.1; return [lo - p, hi + p]; };
    const xr = pad(xs), yr = pad(ys);
    const svg = plot({
      xr, yr, xl: spec.xlabel, yl: spec.ylabel, aria: 'Scatter plot',
      draw: (sx, sy) => pts.map(p => '<circle cx="' + sx(p[0]).toFixed(1) + '" cy="' + sy(p[1]).toFixed(1) + '" r="3.6" fill="' + SERIES(0) + '" opacity=".8"/>').join('') +
        (spec.generated || spec.fit ? '<line class="sv-line" stroke="' + SERIES(1) + '" x1="' + sx(xr[0]).toFixed(1) + '" y1="' + sy(slope * xr[0] + icpt).toFixed(1) + '" x2="' + sx(xr[1]).toFixed(1) + '" y2="' + sy(slope * xr[1] + icpt).toFixed(1) + '"/>' : '')
    });
    return svg + readout([['Correlation r', fmt(r, 3)], ['Least-squares line', 'y = ' + fmt(slope, 3) + 'x ' + (icpt < 0 ? '− ' : '+ ') + fmt(Math.abs(icpt), 3)]]);
  }
});

define('box_plot', {
  label: 'Box plot', aliases: ['statistical_summary'],
  read(input) {
    const groups = input.groups;
    if (!Array.isArray(groups) || !groups.length || groups.length > 6 || !groups.every(g => g && nums(g.values, { min: 4, max: 200 }))) return null;
    return { groups: groups.map((g, i) => ({ name: label(g.name, 30) || 'Group ' + (i + 1), values: g.values })), ylabel: label(input.ylabel) };
  },
  body(spec) {
    const stats = spec.groups.map(g => { const s = [...g.values].sort((a, b) => a - b), q1 = quantile(s, .25), q3 = quantile(s, .75), iqr = q3 - q1; const lo = s.find(v => v >= q1 - 1.5 * iqr), hi = [...s].reverse().find(v => v <= q3 + 1.5 * iqr); return { name: g.name, q1, q3, med: quantile(s, .5), lo, hi, out: s.filter(v => v < lo || v > hi), mean: mean(s), sd: stdev(s), n: s.length }; });
    const all = spec.groups.flatMap(g => g.values), lo = Math.min(...all), hi = Math.max(...all), pad = (hi - lo || 1) * 0.1;
    const svg = plot({
      xr: [0, stats.length], yr: [lo - pad, hi + pad], cat: true, yl: spec.ylabel, aria: 'Box plot',
      draw: (sx, sy, { h, m }) => stats.map((s, i) => { const c = sx(i + .5), bw = (sx(1) - sx(0)) * 0.5; return '<text class="sv-tick" x="' + c + '" y="' + (h - m.b + 14) + '" text-anchor="middle">' + esc(s.name) + '</text>' +
        '<line class="sv-line" stroke="' + SERIES(i) + '" x1="' + c + '" x2="' + c + '" y1="' + sy(s.lo) + '" y2="' + sy(s.hi) + '"/><rect fill="' + SERIES(i) + '" fill-opacity=".25" stroke="' + SERIES(i) + '" stroke-width="2" x="' + (c - bw / 2) + '" y="' + sy(s.q3) + '" width="' + bw + '" height="' + Math.max(1, sy(s.q1) - sy(s.q3)) + '"/><line class="sv-line" stroke="' + SERIES(i) + '" stroke-width="3" x1="' + (c - bw / 2) + '" x2="' + (c + bw / 2) + '" y1="' + sy(s.med) + '" y2="' + sy(s.med) + '"/>' +
        s.out.map(v => '<circle cx="' + c + '" cy="' + sy(v) + '" r="3" fill="none" stroke="' + SERIES(i) + '" stroke-width="1.5"/>').join(''); }).join('')
    });
    return svg + '<table class="sv-table"><thead><tr><th></th><th>n</th><th>Mean</th><th>Std dev</th><th>Q1</th><th>Median</th><th>Q3</th></tr></thead><tbody>' +
      stats.map(s => '<tr><th>' + esc(s.name) + '</th><td>' + s.n + '</td><td>' + fmt(s.mean, 3) + '</td><td>' + fmt(s.sd, 3) + '</td><td>' + fmt(s.q1, 3) + '</td><td>' + fmt(s.med, 3) + '</td><td>' + fmt(s.q3, 3) + '</td></tr>').join('') + '</tbody></table>';
  }
});

define('normal_distribution', {
  label: 'Normal distribution', aliases: ['probability_distribution_normal', 'gaussian'],
  read: input => finite(input.mu ?? 0) && finite(input.sigma ?? 1) && (input.sigma ?? 1) > 0 && Math.abs(input.mu ?? 0) < 1e5 && (input.sigma ?? 1) < 1e5 &&
    (input.shade == null || (Array.isArray(input.shade) && input.shade.length === 2 && input.shade.every(finite))) ? { mu: input.mu ?? 0, sigma: input.sigma ?? 1, shade: input.shade || null } : null,
  controls: spec => [{ name: 'mu', label: 'Mean μ', min: spec.mu - 3 * spec.sigma, max: spec.mu + 3 * spec.sigma, step: spec.sigma / 20, value: spec.mu }, { name: 'sigma', label: 'Std dev σ', min: spec.sigma / 4, max: spec.sigma * 3, step: spec.sigma / 40, value: spec.sigma }],
  body(spec, params) {
    const { mu, sigma } = params, lo = spec.mu - 5 * spec.sigma, hi = spec.mu + 5 * spec.sigma, pdf = x => Math.exp(-0.5 * ((x - mu) / sigma) ** 2) / (sigma * Math.sqrt(2 * Math.PI));
    const top = pdf(mu) * 1.1, N = 120, pts = Array.from({ length: N + 1 }, (_, i) => { const x = lo + (hi - lo) * i / N; return [x, pdf(x)]; });
    const a = spec.shade ? clamp(spec.shade[0], lo, hi) : mu - sigma, b = spec.shade ? clamp(spec.shade[1], lo, hi) : mu + sigma;
    const svg = plot({
      xr: [lo, hi], yr: [0, Math.max(top, pdf(spec.mu) * 0.4)], xl: 'x', yl: 'Density', aria: 'Normal distribution',
      draw: (sx, sy) => { const area = pts.filter(p => p[0] >= a && p[0] <= b); return (area.length ? '<polygon fill="' + SERIES(0) + '" fill-opacity=".25" points="' + [[a, 0], ...area, [b, 0]].map(p => sx(p[0]).toFixed(1) + ',' + sy(p[1]).toFixed(1)).join(' ') + '"/>' : '') + polyline(pts.map(p => [sx(p[0]), sy(p[1])]), SERIES(0)) + '<line class="sv-axis" stroke-dasharray="4 3" x1="' + sx(mu) + '" x2="' + sx(mu) + '" y1="' + sy(0) + '" y2="' + sy(pdf(mu)) + '"/>'; }
    });
    return svg + readout([['μ, σ', fmt(mu, 3) + ', ' + fmt(sigma, 3)], ['P(' + fmt(a, 2) + ' ≤ X ≤ ' + fmt(b, 2) + ')', fmt(normalCdf(b, mu, sigma) - normalCdf(a, mu, sigma), 4)], ['Peak density', fmt(pdf(mu), 4)]]);
  }
});

define('probability_distribution', {
  label: 'Probability distribution', aliases: ['binomial', 'poisson', 'discrete_distribution'],
  read(input) {
    const kind = ['binomial', 'poisson', 'uniform'].includes(input.kind) ? input.kind : input.type === 'poisson' ? 'poisson' : 'binomial';
    if (kind === 'binomial' && !(Number.isInteger(input.n ?? 10) && (input.n ?? 10) >= 1 && (input.n ?? 10) <= 40 && finite(input.p ?? 0.5) && (input.p ?? 0.5) >= 0 && (input.p ?? 0.5) <= 1)) return null;
    if (kind === 'poisson' && !(finite(input.lambda ?? 3) && (input.lambda ?? 3) > 0 && (input.lambda ?? 3) <= 20)) return null;
    return { kind, n: input.n ?? 10, p: input.p ?? 0.5, lambda: input.lambda ?? 3 };
  },
  controls: spec => spec.kind === 'binomial' ? [{ name: 'p', label: 'Probability p', min: 0.01, max: 0.99, step: 0.01, value: spec.p }] : spec.kind === 'poisson' ? [{ name: 'lambda', label: 'Rate λ', min: 0.5, max: 20, step: 0.5, value: spec.lambda }] : [],
  body(spec, params) {
    const K = spec.kind === 'binomial' ? spec.n : spec.kind === 'poisson' ? Math.ceil(params.lambda * 2 + 6) : 6;
    const logFact = n => { let s = 0; for (let i = 2; i <= n; i++) s += Math.log(i); return s; };
    const pm = Array.from({ length: K + 1 }, (_, k) => spec.kind === 'binomial'
      ? (params.p === 0 || params.p === 1 ? Number((k === 0) === (params.p === 0)) : Math.exp(logFact(spec.n) - logFact(k) - logFact(spec.n - k) + k * Math.log(params.p) + (spec.n - k) * Math.log(1 - params.p)))
      : spec.kind === 'poisson' ? Math.exp(-params.lambda + k * Math.log(params.lambda) - logFact(k)) : 1 / (K + 1));
    const m = pm.reduce((a, v, k) => a + k * v, 0), v = pm.reduce((a, p, k) => a + (k - m) ** 2 * p, 0);
    return plot({
      xr: [0, K + 1], yr: [0, Math.max(...pm) * 1.15], cat: true, xl: 'k', yl: 'P(X = k)', aria: 'Probability mass function',
      draw: (sx, sy, { h, m: mg }) => pm.map((p, k) => '<rect class="sv-bar" fill="' + SERIES(0) + '" x="' + (sx(k) + 2).toFixed(1) + '" y="' + sy(p).toFixed(1) + '" width="' + Math.max(1, sx(1) - sx(0) - 4).toFixed(1) + '" height="' + (sy(0) - sy(p)).toFixed(1) + '"/><text class="sv-tick" x="' + sx(k + .5).toFixed(1) + '" y="' + (h - mg.b + 14) + '" text-anchor="middle">' + k + '</text>').join('')
    }) + readout([['Mean', fmt(m, 3)], ['Variance', fmt(v, 3)], ['Std dev', fmt(Math.sqrt(v), 3)]]);
  }
});

// ---- image processing ---------------------------------------------------------------------------------------------
define('convolution', {
  label: 'Convolution', aliases: ['convolution_simulator'],
  read(input) {
    if (!grid(input.image, { maxRows: 10, maxCols: 10, lo: -1e4, hi: 1e4 }) || !grid(input.kernel, { maxRows: 5, maxCols: 5, lo: -1e3, hi: 1e3 })) return null;
    const kh = input.kernel.length, kw = input.kernel[0].length;
    if (kh % 2 === 0 || kw % 2 === 0) return null;
    return { image: input.image, kernel: input.kernel, scale: finite(input.scale) && input.scale !== 0 ? input.scale : 1 };
  },
  controls(spec) { const n = spec.image.length * spec.image[0].length; return [{ name: 'cell', label: 'Output cell', min: 1, max: n, step: 1, value: 1 }]; },
  body(spec, params) {
    const H = spec.image.length, W = spec.image[0].length, kh = spec.kernel.length, kw = spec.kernel[0].length, ry = (kh - 1) / 2, rx = (kw - 1) / 2;
    const at = (y, x) => y < 0 || x < 0 || y >= H || x >= W ? 0 : spec.image[y][x];
    const out = spec.image.map((row, y) => row.map((_, x) => { let s = 0; for (let j = 0; j < kh; j++) for (let i = 0; i < kw; i++) s += spec.kernel[j][i] * at(y + j - ry, x + i - rx); return s / spec.scale; }));
    const cell = clamp(Math.round(params.cell) - 1, 0, H * W - 1), cy = Math.floor(cell / W), cx = cell % W;
    const marks = []; for (let j = 0; j < kh; j++) for (let i = 0; i < kw; i++) { const y = cy + j - ry, x = cx + i - rx; if (y >= 0 && x >= 0 && y < H && x < W) marks.push([y, x]); }
    const terms = []; for (let j = 0; j < kh; j++) for (let i = 0; i < kw; i++) terms.push('(' + fmt(spec.kernel[j][i], 3) + ')(' + fmt(at(cy + j - ry, cx + i - rx), 3) + ')');
    return '<div class="study-compare"><div><strong>Image</strong>' + matrixHtml(spec.image, { mark: marks }) + '</div><div><strong>Kernel</strong>' + matrixHtml(spec.kernel) + '</div><div><strong>Output</strong>' + matrixHtml(out, { mark: [[cy, cx]] }) + '</div></div>' +
      '<p class="study-parameters">Output[' + (cy + 1) + ', ' + (cx + 1) + '] = ' + (spec.scale !== 1 ? '(' : '') + terms.join(' + ') + (spec.scale !== 1 ? ') / ' + fmt(spec.scale, 3) : '') + ' = ' + fmt(out[cy][cx], 3) + '. Outside pixels count as 0.</p>';
  }
});

define('colour_mixer', {
  label: 'Colour mixer', aliases: ['color_mixer', 'rgb_channels', 'rgb_channel_viewer', 'colour_space_converter', 'color_space_converter'],
  read(input) {
    const rgb = input.rgb ?? [200, 120, 40];
    return Array.isArray(rgb) && rgb.length === 3 && rgb.every(byte) ? { rgb } : null;
  },
  controls: spec => ['Red', 'Green', 'Blue'].map((name, i) => ({ name: 'c' + i, label: name, min: 0, max: 255, step: 1, value: spec.rgb[i] })),
  body(spec, params) {
    const [r, g, b] = [params.c0, params.c1, params.c2].map(Math.round), R = r / 255, G = g / 255, B = b / 255;
    const max = Math.max(R, G, B), min = Math.min(R, G, B), d = max - min;
    let hue = d === 0 ? 0 : max === R ? ((G - B) / d + 6) % 6 : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
    hue *= 60;
    const L = (max + min) / 2, Sv = max === 0 ? 0 : d / max, Sl = d === 0 ? 0 : d / (1 - Math.abs(2 * L - 1)), K = 1 - max;
    const chan = (v, c) => '<div class="sv-chan"><span class="sv-swatch" style="background:' + c + '"></span>' + v + '</div>';
    return '<div class="sv-mix"><span class="sv-swatch sv-big" style="background:rgb(' + r + ',' + g + ',' + b + ')"></span><div class="sv-chans">' +
      chan('R ' + r, 'rgb(' + r + ',0,0)') + chan('G ' + g, 'rgb(0,' + g + ',0)') + chan('B ' + b, 'rgb(0,0,' + b + ')') + chan('Gray ' + Math.round(0.299 * r + 0.587 * g + 0.114 * b), 'rgb(' + [0, 1, 2].map(() => Math.round(0.299 * r + 0.587 * g + 0.114 * b)).join(',') + ')') + '</div></div>' +
      readout([['Hex', '#' + hex2(r) + hex2(g) + hex2(b)], ['HSV', fmt(hue, 0) + '°, ' + fmt(Sv * 100, 0) + '%, ' + fmt(max * 100, 0) + '%'], ['HSL', fmt(hue, 0) + '°, ' + fmt(Sl * 100, 0) + '%, ' + fmt(L * 100, 0) + '%'], ['CMYK', [1 - R - K, 1 - G - K, 1 - B - K].map(v => fmt(K >= 1 ? 0 : v / (1 - K) * 100, 0) + '%').join(' ') + ' ' + fmt(K * 100, 0) + '%']]);
  }
});

define('noise_simulator', {
  label: 'Image noise', aliases: ['image_noise_simulator'],
  read(input) {
    const base = readPixels('pixel_grid', input);
    return base ? { ...base, kind: input.kind === 'salt_pepper' ? 'salt_pepper' : 'gaussian' } : null;
  },
  controls: spec => [{ name: 'amount', label: spec.kind === 'gaussian' ? 'Noise std dev' : 'Noise fraction', min: 0, max: spec.kind === 'gaussian' ? 80 : 0.5, step: spec.kind === 'gaussian' ? 1 : 0.01, value: 0 }],
  body(spec, params) {
    const rand = mulberry32(11);
    const noisy = spec.pixels.map(v => spec.kind === 'gaussian' ? clampByte(v + gaussian(rand) * params.amount) : rand() < params.amount ? (rand() < .5 ? 0 : 255) : v);
    const mse = noisy.reduce((a, v, i) => a + (v - spec.pixels[i]) ** 2, 0) / noisy.length;
    return '<div class="study-compare"><div><strong>Original</strong>' + pixels(spec.pixels, spec.width) + '</div><div><strong>With noise</strong>' + pixels(noisy, spec.width) + '</div></div>' +
      readout([['Mean squared error', fmt(mse, 2)], ['PSNR', mse ? fmt(10 * Math.log10(255 ** 2 / mse), 1) + ' dB' : '∞ (no change)']]);
  }
});

define('frequency_filter', {
  label: 'Frequency filter', aliases: ['frequency_filter_visualizer', 'low_pass_filter'],
  read(input) {
    const parts = input.components ?? [{ f: 2, a: 1 }, { f: 12, a: 0.5 }];
    if (!Array.isArray(parts) || !parts.length || parts.length > 5 || !parts.every(p => p && finite(p.f) && p.f > 0 && p.f <= 50 && finite(p.a) && Math.abs(p.a) <= 100)) return null;
    return { parts, mode: input.mode === 'highpass' ? 'highpass' : 'lowpass' };
  },
  controls: spec => [{ name: 'cutoff', label: 'Cut-off frequency', min: 0, max: 50, step: 0.5, value: Math.min(50, Math.max(...spec.parts.map(p => p.f)) / 2 + 1), unit: 'Hz' }],
  body(spec, params) {
    const keep = p => spec.mode === 'lowpass' ? p.f <= params.cutoff : p.f >= params.cutoff, N = 200;
    const sig = (t, filter) => spec.parts.reduce((s, p) => s + (filter && !keep(p) ? 0 : p.a * Math.sin(2 * Math.PI * p.f * t)), 0);
    const top = Math.max(1, spec.parts.reduce((s, p) => s + Math.abs(p.a), 0)) * 1.1;
    const time = plot({
      xr: [0, 1], yr: [-top, top], xl: 'Time (s)', yl: 'Signal', aria: 'Signal before and after filtering', h: 230,
      draw: (sx, sy) => polyline(Array.from({ length: N + 1 }, (_, i) => [sx(i / N), sy(sig(i / N, false))]), SERIES(5), 'opacity=".7"') + polyline(Array.from({ length: N + 1 }, (_, i) => [sx(i / N), sy(sig(i / N, true))]), SERIES(0))
    });
    const maxF = Math.max(20, ...spec.parts.map(p => p.f * 1.2)), maxA = Math.max(...spec.parts.map(p => Math.abs(p.a)), 1) * 1.15;
    const spectrum = plot({
      xr: [0, maxF], yr: [0, maxA], xl: 'Frequency (Hz)', yl: 'Amplitude', aria: 'Spectrum with cut-off', h: 200,
      draw: (sx, sy) => spec.parts.map(p => '<line class="sv-line" stroke-width="5" stroke="' + (keep(p) ? SERIES(0) : SERIES(5)) + '" x1="' + sx(p.f) + '" x2="' + sx(p.f) + '" y1="' + sy(0) + '" y2="' + sy(Math.abs(p.a)) + '"/>').join('') + '<line class="sv-line" stroke-dasharray="5 4" stroke="' + SERIES(4) + '" x1="' + sx(Math.min(params.cutoff, maxF)) + '" x2="' + sx(Math.min(params.cutoff, maxF)) + '" y1="' + sy(0) + '" y2="' + sy(maxA) + '"/>'
    });
    return '<div class="study-compare">' + spectrum + time + '</div><p class="study-parameters">Ideal ' + (spec.mode === 'lowpass' ? 'low-pass' : 'high-pass') + ' filter: grey = removed. The filter is calculated on the sine components, not on a measurement.</p>';
  }
});

// ---- engineering --------------------------------------------------------------------------------------------------
define('robot_arm', {
  label: 'Planar robot arm', aliases: ['robot_arm_diagram', 'kinematics_simulator', 'forward_kinematics'],
  read(input) {
    const links = input.links ?? [1, 1], angles = input.angles ?? links.map(() => 30);
    return nums(links, { min: 2, max: 3, lo: 0.01, hi: 1000 }) && nums(angles, { min: links.length, max: links.length, lo: -360, hi: 360 }) ? { links, angles } : null;
  },
  controls: spec => spec.links.map((_, i) => ({ name: 'q' + i, label: 'Joint ' + (i + 1) + ' angle θ' + (i + 1), min: -180, max: 180, step: 1, value: clamp(spec.angles[i], -180, 180), unit: '°' })),
  body(spec, params) {
    const reach = spec.links.reduce((a, b) => a + b, 0), pts = [[0, 0]];
    let ang = 0;
    spec.links.forEach((l, i) => { ang += params['q' + i] * Math.PI / 180; const p = pts[i]; pts.push([p[0] + l * Math.cos(ang), p[1] + l * Math.sin(ang)]); });
    const e = pts.at(-1), ext = reach * 1.15;
    const svg = plot({
      xr: [-ext, ext], yr: [-ext, ext], xl: 'x', yl: 'y', aria: 'Robot arm',
      draw: (sx, sy) => '<circle cx="' + sx(0) + '" cy="' + sy(0) + '" r="' + (sx(reach) - sx(0)).toFixed(1) + '" fill="none" stroke="' + SERIES(5) + '" stroke-dasharray="5 5"/>' +
        polyline(pts.map(p => [sx(p[0]), sy(p[1])]), SERIES(0), 'stroke-width="6" stroke-linecap="round" stroke-linejoin="round"') +
        pts.map((p, i) => '<circle cx="' + sx(p[0]).toFixed(1) + '" cy="' + sy(p[1]).toFixed(1) + '" r="' + (i === pts.length - 1 ? 6 : 5) + '" fill="' + (i === pts.length - 1 ? SERIES(1) : 'var(--sv-paper,#fff)') + '" stroke="' + SERIES(0) + '" stroke-width="2.5"/>').join('')
    });
    return svg + readout([['End effector', '(' + fmt(e[0], 3) + ', ' + fmt(e[1], 3) + ')'], ['Reach', fmt(Math.hypot(e[0], e[1]), 3) + ' of ' + fmt(reach, 3)], ['Orientation Σθ', fmt(ang * 180 / Math.PI, 1) + '°']]);
  }
});

define('free_body_diagram', {
  label: 'Free-body diagram', aliases: ['force_diagram'],
  read(input) {
    const forces = input.forces;
    return Array.isArray(forces) && forces.length >= 1 && forces.length <= 6 && forces.every(f => f && finite(f.magnitude) && f.magnitude >= 0 && f.magnitude <= 1e6 && finite(f.angle ?? 0) && text(f.label ?? '', 20) != null)
      ? { forces: forces.map(f => ({ label: f.label || 'F', magnitude: f.magnitude, angle: f.angle ?? 0 })), unit: label(input.unit, 8) || 'N' } : null;
  },
  controls: spec => spec.forces.map((f, i) => ({ name: 'f' + i, label: f.label, min: 0, max: Math.max(1, f.magnitude * 2), step: Math.max(0.1, f.magnitude / 50), value: f.magnitude, unit: spec.unit })),
  body(spec, params) {
    const mags = spec.forces.map((_, i) => params['f' + i]), top = Math.max(...mags, 1e-9), R = 100;
    const fx = spec.forces.map((f, i) => mags[i] * Math.cos(f.angle * Math.PI / 180)), fy = spec.forces.map((f, i) => mags[i] * Math.sin(f.angle * Math.PI / 180));
    const rx = fx.reduce((a, b) => a + b, 0), ry = fy.reduce((a, b) => a + b, 0), k = R / top;
    const arrows = spec.forces.map((f, i) => { const x = 160 + fx[i] * k, y = 110 - fy[i] * k; return '<line class="sv-line" stroke="' + SERIES(i) + '" marker-end="url(#sv-arrow3)" x1="160" y1="110" x2="' + x.toFixed(1) + '" y2="' + y.toFixed(1) + '"/><text class="sv-note" x="' + (x + (fx[i] >= 0 ? 6 : -6)).toFixed(1) + '" y="' + (y - 5).toFixed(1) + '" text-anchor="' + (fx[i] >= 0 ? 'start' : 'end') + '">' + esc(f.label) + ' = ' + fmt(mags[i], 2) + '</text>'; }).join('');
    return '<svg class="sv-svg" viewBox="0 0 320 220" role="img" aria-label="Free-body diagram"><defs><marker id="sv-arrow3" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="context-stroke"/></marker></defs>' +
      '<rect x="144" y="94" width="32" height="32" fill="var(--sv-paper,#fff)" stroke="currentColor" stroke-width="2"/>' + arrows + '</svg>' +
      readout([['ΣFx', fmt(rx, 3) + ' ' + spec.unit], ['ΣFy', fmt(ry, 3) + ' ' + spec.unit], ['Resultant', fmt(Math.hypot(rx, ry), 3) + ' ' + spec.unit + ' at ' + fmt(Math.atan2(ry, rx) * 180 / Math.PI, 1) + '°'], ['Equilibrium', Math.hypot(rx, ry) < 1e-6 ? 'yes (ΣF = 0)' : 'no']]);
  }
});

define('control_block', {
  label: 'Control block diagram', aliases: ['control_block_diagram', 'feedback_system'],
  read(input) {
    const blocks = input.blocks ?? ['Controller', 'Plant'];
    return Array.isArray(blocks) && blocks.length >= 1 && blocks.length <= 5 && blocks.every(b => text(b, 30)) && text(input.sensor ?? '', 30) != null
      ? { blocks, sensor: input.sensor || '', input: label(input.input, 12) || 'r(t)', output: label(input.output, 12) || 'y(t)', feedback: input.feedback !== false } : null;
  },
  body(spec) {
    const bw = 104, bh = 44, gap = 40, sumX = 96, y = 54, mid = y + bh / 2, n = spec.blocks.length;
    const x1 = sumX + 14, end = x1 + n * (bw + gap) + gap * 0.5, W = end + 70, fy = y + 104, H = spec.feedback ? fy + 30 : y + 80;
    const wire = (pts, arrow = false) => '<polyline fill="none" stroke="currentColor" stroke-width="1.8"' + (arrow ? ' marker-end="url(#sv-arrow4)"' : '') + ' points="' + pts.map(p => p.join(',')).join(' ') + '"/>';
    const box = (x, yy, w, text_, k) => '<rect x="' + x + '" y="' + yy + '" width="' + w + '" height="' + bh + '" rx="5" fill="var(--sv-paper,#fff)" stroke="' + SERIES(k) + '" stroke-width="2.2"/><text class="sv-note" x="' + (x + w / 2) + '" y="' + (yy + bh / 2 + 4) + '" text-anchor="middle">' + esc(text_) + '</text>';
    let s = '<svg class="sv-svg" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Block diagram"><defs><marker id="sv-arrow4" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="context-stroke"/></marker></defs>';
    s += '<text class="sv-note" x="6" y="' + (mid - 8) + '">' + esc(spec.input) + '</text>' + wire([[6, mid], [sumX - 14, mid]], true);
    s += '<circle cx="' + sumX + '" cy="' + mid + '" r="14" fill="var(--sv-paper,#fff)" stroke="currentColor" stroke-width="1.8"/><text class="sv-note" x="' + sumX + '" y="' + (mid + 4) + '" text-anchor="middle">Σ</text><text class="sv-tick" x="' + (sumX - 24) + '" y="' + (mid - 6) + '">+</text>';
    if (spec.feedback) s += '<text class="sv-tick" x="' + (sumX + 6) + '" y="' + (mid + 30) + '">−</text>';
    let x = x1;
    spec.blocks.forEach((name, i) => { s += wire([[i ? x - gap : sumX + 14, mid], [x, mid]], true) + box(x, y, bw, name, i); x += bw + gap; });
    s += wire([[x - gap, mid], [end + 40, mid]], true) + '<text class="sv-note" x="' + (end + 6) + '" y="' + (mid - 8) + '">' + esc(spec.output) + '</text>';
    if (spec.feedback) {
      const tap = end - 6;
      if (spec.sensor) {
        const sw = 104, sx = (sumX + tap) / 2 - sw / 2;
        s += wire([[tap, mid], [tap, fy], [sx + sw, fy]]) + box(sx, fy - bh / 2, sw, spec.sensor, 4) + wire([[sx, fy], [sumX, fy], [sumX, mid + 14]], true);
      } else s += wire([[tap, mid], [tap, fy], [sumX, fy], [sumX, mid + 14]], true);
    }
    return s + '</svg>';
  }
});

define('signal_plot', {
  label: 'Signal', aliases: ['waveform', 'signal'],
  read(input) {
    const kind = ['sine', 'square', 'sawtooth', 'triangle'].includes(input.kind) ? input.kind : 'sine';
    const a = input.amplitude ?? 1, f = input.frequency ?? 2, ph = input.phase ?? 0;
    return [a, f, ph].every(finite) && a > 0 && a <= 1e4 && f > 0 && f <= 20 && Math.abs(ph) <= 360 ? { kind, amplitude: a, frequency: f, phase: ph, window: finite(input.window) && input.window > 0 && input.window <= 100 ? input.window : 1 } : null;
  },
  controls: spec => [{ name: 'amplitude', label: 'Amplitude', min: spec.amplitude / 4, max: spec.amplitude * 3, step: spec.amplitude / 20, value: spec.amplitude }, { name: 'frequency', label: 'Frequency', min: 0.5, max: 20, step: 0.5, value: spec.frequency, unit: 'Hz' }, { name: 'phase', label: 'Phase', min: -180, max: 180, step: 5, value: spec.phase, unit: '°' }],
  body(spec, params) {
    const wave = t => { const u = (((params.frequency * t + params.phase / 360) % 1) + 1) % 1; return params.amplitude * (spec.kind === 'sine' ? Math.sin(2 * Math.PI * u) : spec.kind === 'square' ? (u < .5 ? 1 : -1) : spec.kind === 'sawtooth' ? 2 * u - 1 : 1 - 4 * Math.abs(u - .5)); };
    const N = 400, top = spec.amplitude * 3.2;
    return plot({ xr: [0, spec.window], yr: [-top, top], xl: 'Time (s)', yl: 'Amplitude', aria: 'Signal', draw: (sx, sy) => polyline(Array.from({ length: N + 1 }, (_, i) => { const t = spec.window * i / N; return [sx(t), sy(wave(t))]; }), SERIES(0)) }) +
      readout([['Period T = 1/f', fmt(1 / params.frequency, 4) + ' s'], ['Peak-to-peak', fmt(2 * params.amplitude, 3)], ['RMS', fmt(params.amplitude * (spec.kind === 'sine' ? Math.SQRT1_2 : spec.kind === 'square' ? 1 : Math.sqrt(1 / 3)), 3)]]);
  }
});

define('circuit_diagram', {
  label: 'Circuit', aliases: ['circuit'],
  read(input) {
    const parts = input.elements;
    const ok = Array.isArray(parts) && parts.length >= 1 && parts.length <= 5 && parts.every(p => p && ['R', 'C', 'L'].includes(p.type) && finite(p.value) && p.value > 0 && p.value < 1e12 && text(p.label ?? '', 12) != null);
    return ok && finite(input.voltage ?? 0) ? { topology: input.topology === 'parallel' ? 'parallel' : 'series', parts: parts.map((p, i) => ({ type: p.type, value: p.value, label: p.label || p.type + (i + 1) })), voltage: input.voltage ?? null } : null;
  },
  body(spec) {
    const n = spec.parts.length, par = spec.topology === 'parallel';
    const W = par ? 90 + n * 110 : 100 + n * 110, H = par ? 150 : 120, wires = [], comps = [];
    const label_ = (p, x, y, anchor = 'middle') => '<text class="sv-note" x="' + x + '" y="' + y + '" text-anchor="' + anchor + '">' + esc(p.label + ' = ' + fmt(p.value, 3)) + '</text>';
    if (par) {
      const left = 40, right = W - 40, top = 30, bottom = H - 30;
      wires.push([[left, top], [right, top]], [[left, bottom], [right, bottom]], [[left, top], [left, bottom]]);
      spec.parts.forEach((p, i) => { const x = 90 + i * 110; wires.push([[x, top], [x, H / 2 - 20]], [[x, H / 2 + 20], [x, bottom]]); comps.push('<rect x="' + (x - 11) + '" y="' + (H / 2 - 20) + '" width="22" height="40" fill="var(--sv-paper,#fff)" stroke="' + SERIES(i) + '" stroke-width="2.2"/>' + label_(p, x + 16, H / 2 + 4, 'start')); });
    } else {
      const left = 36, right = W - 36, top = 40, bottom = H - 24;
      wires.push([[left, top], [right, top], [right, bottom], [left, bottom], [left, top]]);
      spec.parts.forEach((p, i) => { const x = 90 + i * 110; comps.push('<rect x="' + (x - 22) + '" y="' + (top - 12) + '" width="44" height="24" fill="var(--sv-paper,#fff)" stroke="' + SERIES(i) + '" stroke-width="2.2"/>' + label_(p, x, top - 20)); });
    }
    let s = '<svg class="sv-svg" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Circuit">' + wires.map(w => '<polyline fill="none" stroke="currentColor" stroke-width="1.8" points="' + w.map(p => p.join(',')).join(' ') + '"/>').join('') + comps.join('');
    if (spec.voltage != null) s += '<circle cx="' + (par ? 40 : 36) + '" cy="' + (par ? H / 2 : (H + 16) / 2) + '" r="13" fill="var(--sv-paper,#fff)" stroke="currentColor" stroke-width="2"/><text class="sv-note" x="' + (par ? 40 : 36) + '" y="' + ((par ? H / 2 : (H + 16) / 2) + 4) + '" text-anchor="middle">V</text>';
    s += '</svg>';
    const rows = [], kinds = new Set(spec.parts.map(p => p.type)), eq = {};
    for (const k of kinds) {
      const v = spec.parts.filter(p => p.type === k).map(p => p.value), additive = (par && k === 'C') || (!par && k !== 'C');
      eq[k] = additive ? v.reduce((a, b) => a + b, 0) : 1 / v.reduce((a, b) => a + 1 / b, 0);
      rows.push([{ R: 'Equivalent resistance', C: 'Equivalent capacitance', L: 'Equivalent inductance' }[k], fmt(eq[k], 4)]);
    }
    if (kinds.size === 1 && kinds.has('R') && spec.voltage != null) rows.push(['Source current I = V / R', fmt(spec.voltage / eq.R, 4) + ' A']);
    return s + readout(rows);
  }
});

define('mass_spring_damper', {
  label: 'Mass-spring-damper', aliases: ['mechanical_system_diagram', 'mechanical_system'],
  read: input => [input.m ?? 1, input.k ?? 20, input.c ?? 2].every(v => finite(v) && v > 0 && v < 1e6) ? { m: input.m ?? 1, k: input.k ?? 20, c: input.c ?? 2 } : null,
  controls: spec => [{ name: 'm', label: 'Mass m', min: spec.m / 4, max: spec.m * 4, step: spec.m / 20, value: spec.m, unit: 'kg' }, { name: 'k', label: 'Spring k', min: spec.k / 4, max: spec.k * 4, step: spec.k / 20, value: spec.k, unit: 'N/m' }, { name: 'c', label: 'Damping c', min: 0, max: spec.c * 6, step: spec.c / 20, value: spec.c, unit: 'N·s/m' }],
  body(spec, params) {
    const wn = Math.sqrt(params.k / params.m), zeta = params.c / (2 * Math.sqrt(params.k * params.m)), wd = wn * Math.sqrt(Math.max(0, 1 - zeta * zeta)), T = 6 / Math.max(0.2, zeta * wn || wn / 2);
    const x = t => zeta < 1 ? Math.exp(-zeta * wn * t) * (Math.cos(wd * t) + (zeta * wn / (wd || 1)) * Math.sin(wd * t)) : zeta === 1 ? (1 + wn * t) * Math.exp(-wn * t) : (() => { const s = Math.sqrt(zeta * zeta - 1), a = -wn * (zeta - s), b = -wn * (zeta + s); return (b * Math.exp(a * t) - a * Math.exp(b * t)) / (b - a); })();
    const N = 240, tmax = Math.min(T, 20);
    return plot({ xr: [0, tmax], yr: [-1.1, 1.1], xl: 'Time (s)', yl: 'Displacement (initial = 1)', aria: 'Free response', draw: (sx, sy) => polyline(Array.from({ length: N + 1 }, (_, i) => { const t = tmax * i / N; return [sx(t), sy(x(t))]; }), SERIES(0)) }) +
      readout([['Natural frequency ωₙ = √(k/m)', fmt(wn, 3) + ' rad/s'], ['Damping ratio ζ = c / 2√(km)', fmt(zeta, 3)], ['Behaviour', zeta === 0 ? 'undamped oscillation' : zeta < 1 ? 'underdamped (oscillates and decays)' : zeta === 1 ? 'critically damped' : 'overdamped (no oscillation)']]);
  }
});

// ---- text in boxes: wrap words, measure them, draw them as centred lines (no text leaves its box) ----
const NOTE_CH = 7.4, TICK_CH = 6.4; // average glyph width of .sv-note (12.5px semibold) and .sv-tick (11px)
function wrapWords(value, max, maxLines) {
  const lines = [];
  for (let word of String(value || '').split(/\s+/).filter(Boolean)) {
    while (word.length > max) { lines.push(word.slice(0, max - 1) + '-'); word = word.slice(max - 1); }
    const last = lines.length ? lines[lines.length - 1] : null;
    if (last !== null && (last + ' ' + word).length <= max && !last.endsWith('-')) lines[lines.length - 1] = last + ' ' + word; else lines.push(word);
  }
  if (lines.length > maxLines) { lines.length = maxLines; lines[maxLines - 1] = lines[maxLines - 1].replace(/.?$/, '…'); }
  return lines.length ? lines : [''];
}
const textWidth = (lines, ch) => Math.max(0, ...lines.map(l => l.length * ch));
const svgLines = (lines, x, y, step, cls) => lines.map((l, k) => '<text class="' + cls + '" x="' + x.toFixed(1) + '" y="' + (y + k * step).toFixed(1) + '" text-anchor="middle">' + esc(l) + '</text>').join('');

// ---- general educational layouts ---------------------------------------------------------------------------------
define('process_flow', {
  label: 'Process', aliases: ['process', 'pipeline'],
  read(input) {
    const steps = input.steps;
    return Array.isArray(steps) && steps.length >= 2 && steps.length <= 10 && steps.every(s => typeof s === 'string' ? s.length <= 80 : s && text(s.title, 60) && text(s.text ?? '', 200) != null)
      ? { steps: steps.map(s => typeof s === 'string' ? { title: s, text: '' } : { title: s.title, text: s.text || '' }) } : null;
  },
  body: spec => '<ol class="sv-flow">' + spec.steps.map(s => '<li><strong>' + esc(s.title) + '</strong>' + (s.text ? '<span>' + esc(s.text) + '</span>' : '') + '</li>').join('') + '</ol>'
});

define('flowchart', {
  label: 'Flowchart', aliases: ['mermaid'],
  read(input) {
    const nodes = input.nodes, edges = input.edges;
    if (!Array.isArray(nodes) || nodes.length < 2 || nodes.length > 14 || !Array.isArray(edges) || edges.length > 30) return null;
    const ids = new Set();
    for (const n of nodes) { if (!n || !/^\w{1,12}$/.test(String(n.id)) || ids.has(String(n.id)) || !text(n.label, 40)) return null; ids.add(String(n.id)); }
    const list = edges.map(e => Array.isArray(e) ? { from: String(e[0]), to: String(e[1]), label: String(e[2] ?? '') } : { from: String(e?.from), to: String(e?.to), label: String(e?.label ?? '') });
    return list.every(e => ids.has(e.from) && ids.has(e.to) && e.label.length <= 24) ? { nodes: nodes.map(n => ({ id: String(n.id), label: n.label, shape: n.shape === 'decision' ? 'decision' : 'box' })), edges: list } : null;
  },
  body(spec) {
    // layers: longest path from the start, ignoring the edges that close a loop (found by a depth-first walk)
    const out = new Map(spec.nodes.map(n => [n.id, []]));
    for (const e of spec.edges) out.get(e.from).push(e);
    const back = new Set(), state = new Map();
    const walk = id => { state.set(id, 1); for (const e of out.get(id)) { const st = state.get(e.to); if (st === 1) back.add(e); else if (!st) walk(e.to); } state.set(id, 2); };
    for (const n of spec.nodes) if (!state.get(n.id)) walk(n.id);
    const layer = new Map(spec.nodes.map(n => [n.id, 0]));
    for (let pass = 0; pass < spec.nodes.length; pass++) for (const e of spec.edges) if (!back.has(e) && e.from !== e.to && layer.get(e.to) <= layer.get(e.from)) layer.set(e.to, layer.get(e.from) + 1);
    const rows = [];
    for (const n of spec.nodes) (rows[layer.get(n.id)] ||= []).push(n);
    for (let r = rows.length - 1; r >= 0; r--) if (!rows[r]) rows.splice(r, 1);
    // every box is as wide as its (wrapped) words, and the boxes of a row sit side by side: nothing overlaps
    const box = new Map(spec.nodes.map(n => { const lines = wrapWords(n.label, 18, 4); return [n.id, { lines, w: Math.max(96, textWidth(lines, NOTE_CH) + 24), h: lines.length * 16 + 18 }]; }));
    const GAP = 28, ROW_GAP = spec.edges.some(e => e.label) ? 70 : 56, pos = new Map();
    const W = Math.max(560, ...rows.map(row => row.reduce((sum, n) => sum + box.get(n.id).w, 0) + GAP * (row.length - 1) + 40));
    // x positions: each row centred first, then nodes go under their parents (downward pass) and parents over their children
    // (upward pass), every row pushed apart only as far as needed so boxes never touch
    const pack = (row, want) => {
      const list = row.map(n => ({ n, w: box.get(n.id).w, c: want(n) })).sort((p, q) => p.c - q.c);
      let edge = 20 - GAP;
      for (const p of list) { p.c = Math.max(p.c, edge + GAP + p.w / 2); edge = p.c + p.w / 2; }
      const over = edge - (W - 20);
      if (over > 0) for (const p of list) p.c -= over;
      for (const p of list) xOf.set(p.n.id, p.c);
    };
    const xOf = new Map();
    const mean = xs => (xs.length ? xs.reduce((p, q) => p + q, 0) / xs.length : null);
    const parentsX = n => mean(spec.edges.filter(e => e.to === n.id && !back.has(e) && xOf.has(e.from) && layer.get(e.from) < layer.get(n.id)).map(e => xOf.get(e.from)));
    const childrenX = n => mean(spec.edges.filter(e => e.from === n.id && !back.has(e) && xOf.has(e.to) && layer.get(e.to) > layer.get(n.id)).map(e => xOf.get(e.to)));
    rows.forEach(row => {
      const width = row.reduce((sum, n) => sum + box.get(n.id).w, 0) + GAP * (row.length - 1);
      let x = (W - width) / 2;
      for (const n of row) { xOf.set(n.id, x + box.get(n.id).w / 2); x += box.get(n.id).w + GAP; }
    });
    for (let round = 0; round < 3; round++) {
      for (let r = 1; r < rows.length; r++) pack(rows[r], n => parentsX(n) ?? xOf.get(n.id));
      for (let r = rows.length - 2; r >= 0; r--) pack(rows[r], n => childrenX(n) ?? xOf.get(n.id));
    }
    let top = 20;
    rows.forEach(row => {
      const rowH = Math.max(...row.map(n => box.get(n.id).h));
      for (const n of row) pos.set(n.id, [xOf.get(n.id), top + rowH / 2]);
      top += rowH + ROW_GAP;
    });
    const H = top - ROW_GAP + 20;
    // the picture is cropped to the boxes (plus room on the right for loop arrows), so it sits centred, not pushed to one side
    const loops = spec.edges.some(e => back.has(e) || layer.get(e.to) <= layer.get(e.from)) ? 70 : 0;
    const left = Math.min(...spec.nodes.map(n => pos.get(n.id)[0] - box.get(n.id).w / 2));
    for (const [id, [x, y]] of pos) pos.set(id, [x - left + 20 + loops / 2, y]);
    const right = Math.max(...spec.nodes.map(n => pos.get(n.id)[0] + box.get(n.id).w / 2));
    const VW = right + 20 + loops / 2;
    let s = '<svg class="sv-svg sv-fit" style="--sv-w:' + Math.round(VW) + 'px" viewBox="0 0 ' + Math.round(VW) + ' ' + H + '" role="img" aria-label="Flowchart"><defs><marker id="sv-arrow5" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="context-stroke"/></marker></defs>';
    spec.edges.forEach((e, k) => {
      const [x1, y1] = pos.get(e.from), [x2, y2] = pos.get(e.to), a = box.get(e.from), b = box.get(e.to);
      if (!back.has(e) && layer.get(e.to) > layer.get(e.from)) {
        const sy = y1 + a.h / 2, ty = y2 - b.h / 2;
        s += '<line stroke="currentColor" stroke-width="1.6" marker-end="url(#sv-arrow5)" x1="' + x1.toFixed(1) + '" y1="' + sy + '" x2="' + x2.toFixed(1) + '" y2="' + (ty - 2) + '"/>';
        if (e.label) s += '<text class="sv-tick" x="' + ((x1 + x2) / 2 + 6).toFixed(1) + '" y="' + ((sy + ty) / 2 + 4).toFixed(1) + '">' + esc(e.label) + '</text>';
      } else { // back or sideways: round the outside, on the right of every box
        const out = right + 24 + (k % 3) * 10, sx = x1 + a.w / 2, tx = x2 + b.w / 2;
        s += '<path fill="none" stroke="currentColor" stroke-width="1.6" marker-end="url(#sv-arrow5)" d="M' + sx.toFixed(1) + ' ' + y1 + ' C' + out + ' ' + y1 + ' ' + out + ' ' + y2 + ' ' + (tx + 2).toFixed(1) + ' ' + y2 + '"/>';
        if (e.label) s += '<text class="sv-tick" x="' + (out + 4) + '" y="' + ((y1 + y2) / 2).toFixed(1) + '">' + esc(e.label) + '</text>';
      }
    });
    for (const n of spec.nodes) {
      const [x, y] = pos.get(n.id), b = box.get(n.id);
      s += n.shape === 'decision' ? '<polygon fill="var(--sv-paper,#fff)" stroke="' + SERIES(1) + '" stroke-width="2.2" points="' + [[x, y - b.h / 2 - 6], [x + b.w / 2 + 8, y], [x, y + b.h / 2 + 6], [x - b.w / 2 - 8, y]].map(p => p.map(v => v.toFixed(1)).join(',')).join(' ') + '"/>'
        : '<rect x="' + (x - b.w / 2).toFixed(1) + '" y="' + (y - b.h / 2).toFixed(1) + '" width="' + b.w.toFixed(1) + '" height="' + b.h + '" rx="6" fill="var(--sv-paper,#fff)" stroke="' + SERIES(0) + '" stroke-width="2.2"/>';
      s += svgLines(b.lines, x, y - (b.lines.length - 1) * 8 + 4, 16, 'sv-note');
    }
    return s + '</svg>';
  }
});

define('timeline', {
  label: 'Timeline',
  read(input) {
    const events = input.events;
    return Array.isArray(events) && events.length >= 2 && events.length <= 12 && events.every(e => e && text(String(e.when), 30) && text(e.title, 80) && text(e.text ?? '', 240) != null) ? { events: events.map(e => ({ when: String(e.when), title: e.title, text: e.text || '' })) } : null;
  },
  body: spec => '<ol class="sv-timeline">' + spec.events.map(e => '<li><time>' + esc(e.when) + '</time><div><strong>' + esc(e.title) + '</strong>' + (e.text ? '<span>' + esc(e.text) + '</span>' : '') + '</div></li>').join('') + '</ol>'
});

define('concept_diagram', {
  label: 'Concept map', aliases: ['concept_map'],
  read(input) {
    return text(input.center, 40) && Array.isArray(input.nodes) && input.nodes.length >= 2 && input.nodes.length <= 8 && input.nodes.every(n => n && text(n.label, 30) && text(n.note ?? '', 80) != null)
      ? { center: input.center, nodes: input.nodes.map(n => ({ label: n.label, note: n.note || '' })) } : null;
  },
  body(spec) {
    // boxes sized to their words, placed round an ellipse that grows until no two boxes touch
    const n = spec.nodes.length;
    const centre = wrapWords(spec.center, 16, 3);
    const crx = Math.max(70, textWidth(centre, 8) / 2 + 22), cry = 18 + centre.length * 9;
    const boxes = spec.nodes.map(node => {
      const title = wrapWords(node.label, 18, 3), note = node.note ? wrapWords(node.note, 26, 4) : [];
      return { title, note, w: Math.max(110, textWidth(title, NOTE_CH), textWidth(note, TICK_CH)) + 22, h: title.length * 16 + note.length * 14 + 16 };
    });
    const place = (rx, ry) => boxes.map((b, i) => { const ang = -Math.PI / 2 + 2 * Math.PI * i / n; return { ...b, x: Math.cos(ang) * rx, y: Math.sin(ang) * ry }; });
    const clash = list => list.some((p, i) => list.some((q, j) => j > i && Math.abs(p.x - q.x) < (p.w + q.w) / 2 + 12 && Math.abs(p.y - q.y) < (p.h + q.h) / 2 + 10)) ||
      list.some(p => Math.abs(p.x) < crx + p.w / 2 + 8 && Math.abs(p.y) < cry + p.h / 2 + 8);
    let rx = 200, ry = 120, placed = place(rx, ry);
    for (let k = 0; k < 40 && clash(placed); k++) { rx *= 1.08; ry *= 1.08; placed = place(rx, ry); }
    const minX = Math.min(-crx, ...placed.map(p => p.x - p.w / 2)) - 12, maxX = Math.max(crx, ...placed.map(p => p.x + p.w / 2)) + 12;
    const minY = Math.min(-cry, ...placed.map(p => p.y - p.h / 2)) - 12, maxY = Math.max(cry, ...placed.map(p => p.y + p.h / 2)) + 12;
    const W = maxX - minX, H = maxY - minY, cx = -minX, cy = -minY;
    let s = '<svg class="sv-svg sv-fit" style="--sv-w:' + Math.round(W) + 'px" viewBox="0 0 ' + W.toFixed(0) + ' ' + H.toFixed(0) + '" role="img" aria-label="Concept map">';
    placed.forEach((p, i) => {
      const x = cx + p.x, y = cy + p.y;
      s += '<line stroke="' + SERIES(i) + '" stroke-width="1.8" x1="' + cx + '" y1="' + cy + '" x2="' + x.toFixed(1) + '" y2="' + y.toFixed(1) + '"/>';
      s += '<rect x="' + (x - p.w / 2).toFixed(1) + '" y="' + (y - p.h / 2).toFixed(1) + '" width="' + p.w.toFixed(1) + '" height="' + p.h + '" rx="8" fill="var(--sv-paper,#fff)" stroke="' + SERIES(i) + '" stroke-width="2"/>';
      const first = y - p.h / 2 + 8 + 12;
      s += svgLines(p.title, x, first, 16, 'sv-note') + svgLines(p.note, x, first + p.title.length * 16, 14, 'sv-tick');
    });
    return s + '<ellipse cx="' + cx + '" cy="' + cy + '" rx="' + crx.toFixed(1) + '" ry="' + cry + '" fill="' + SERIES(0) + '"/>' +
      centre.map((l, k) => '<text x="' + cx + '" y="' + (cy + 5 - (centre.length - 1) * 9 + k * 18).toFixed(1) + '" text-anchor="middle" fill="#fff" font-weight="700" font-size="14">' + esc(l) + '</text>').join('') + '</svg>';
  }
});

define('data_table', {
  label: 'Table', aliases: ['table'],
  read(input) {
    const cols = input.columns, rows = input.rows;
    return Array.isArray(cols) && cols.length >= 1 && cols.length <= 8 && cols.every(c => text(String(c), 40)) && Array.isArray(rows) && rows.length >= 1 && rows.length <= 30 && rows.every(r => Array.isArray(r) && r.length === cols.length && r.every(v => (typeof v === 'number' && finite(v)) || text(String(v), 120)))
      ? { columns: cols.map(String), rows } : null;
  },
  body: spec => '<table class="sv-table"><thead><tr>' + spec.columns.map(c => '<th>' + esc(c) + '</th>').join('') + '</tr></thead><tbody>' + spec.rows.map(r => '<tr>' + r.map(v => '<td>' + esc(v) + '</td>').join('') + '</tr>').join('') + '</tbody></table>'
});

define('before_after', {
  label: 'Before and after', aliases: ['before_after_comparison', 'image_comparison'],
  read(input) {
    return nums(input.before, { max: 256, lo: 0, hi: 255 }) && nums(input.after, { max: 256, lo: 0, hi: 255 }) && input.before.length === input.after.length && (input.width == null || (Number.isInteger(input.width) && input.width >= 1 && input.width <= 16 && input.before.length % input.width === 0))
      ? { before: input.before, after: input.after, width: input.width ?? Math.min(input.before.length, 8), cap: [label(input.beforeLabel) || 'Before', label(input.afterLabel) || 'After'] } : null;
  },
  body: spec => '<div class="study-compare"><div><strong>' + esc(spec.cap[0]) + '</strong>' + pixels(spec.before, spec.width) + '</div><div><strong>' + esc(spec.cap[1]) + '</strong>' + pixels(spec.after, spec.width) + '</div></div>' +
    readout([['Mean change', fmt(mean(spec.after.map((v, i) => v - spec.before[i])), 2)], ['Largest change', fmt(Math.max(...spec.after.map((v, i) => Math.abs(v - spec.before[i]))), 0)]])
});

// ---- image lab: a synthetic picture, processed, with the pixels before and after -----------------------------------------------
// The AI names a scene and the operations (CLAHE, equalise, gamma, blur, sharpen, Laplacian, ...). The app draws the picture,
// runs the real algorithm on it and shows original / result side by side, with histograms, a row profile and a block of pixel values.
const LAB_W = 96, LAB_H = 72;
const hash2 = (x, y) => { const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return s - Math.floor(s); };
/** Smooth value noise: random lattice values blended with a smoothstep. */
const vnoise = (x, y) => { const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0, sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy); const a = hash2(x0, y0), b = hash2(x0 + 1, y0), c = hash2(x0, y0 + 1), d = hash2(x0 + 1, y0 + 1); return (a + (b - a) * sx) + ((c + (d - c) * sx) - (a + (b - a) * sx)) * sy; };
const smooth = (a, b, t) => { const k = clamp((t - a) / (b - a), 0, 1); return k * k * (3 - 2 * k); };
const tent = (u, c, w) => Math.max(0, 1 - Math.abs(u - c) / w);
function landscape(u, v) {
  const far = 0.62 - 0.30 * tent(u, 0.28, 0.30), near = 0.72 - 0.26 * tent(u, 0.72, 0.34), front = 0.90 - 0.07 * u;
  const sun = Math.hypot(u - 0.78, (v - 0.2) * 0.75) < 0.085;
  let value;
  if (v >= front) value = 36 + 10 * hash2(u * 90, v * 90);
  else if (v >= near) value = 66 + 8 * hash2(u * 60, v * 60);
  else if (v >= far) value = 98 + 6 * hash2(u * 70, v * 70);
  else value = sun ? 238 : 176 - 36 * v + 3 * hash2(u * 50, v * 50);
  return value;
}
const SCENES = {
  landscape: (u, v) => landscape(u, v),
  // washed out (a narrow band of greys) but full of fine local detail, which is what CLAHE brings out
  low_contrast: (u, v) => 100 + landscape(u, v) * 0.2 + 30 * (vnoise(u * 9, v * 7) - 0.5) + 14 * (vnoise(u * 26, v * 20) - 0.5) + 6 * (hash2(u * 96, v * 72) - 0.5) + (v > 0.74 ? 7 * Math.sin(u * 140) : 0),
  dark: (u, v) => landscape(u, v) * 0.32,
  bright: (u, v) => 255 - (255 - landscape(u, v)) * 0.32,
  window: (u, v) => {
    const inside = u > 0.22 && u < 0.78 && v > 0.12 && v < 0.88, pane = u > 0.29 && u < 0.71 && v > 0.19 && v < 0.81 && Math.abs(u - 0.5) > 0.025 && Math.abs(v - 0.5) > 0.025;
    return inside ? (pane ? 214 : 34) : 172 - 20 * v;
  },
  edge: (u, v) => 58 + 150 * smooth(0.42, 0.58, u) + 3 * hash2(u * 70, v * 70),
  gratings: (u, v, f) => (Math.floor(u * f * 2) % 2 ? 222 : 34),
  checkerboard: (u, v, f) => ((Math.floor(u * f * 2) + Math.floor(v * f * 1.5)) % 2 ? 222 : 32),
  sine: (u, v, f) => 128 + 108 * Math.sin(2 * Math.PI * f * u),
  gradient: (u) => 255 * u,
  shapes: (u, v) => (Math.hypot(u - 0.3, (v - 0.5) * 0.75) < 0.2 ? 205 : u > 0.56 && u < 0.86 && v > 0.25 && v < 0.75 ? 148 : Math.hypot(u - 0.14, v - 0.2) < 0.035 ? 248 : 84)
};
const SCENE_FREQ = { gratings: 4, checkerboard: 4, sine: 3 };
const sceneCache = new Map();
function labScene(name, freq) {
  const key = name + ':' + freq;
  if (sceneCache.has(key)) return sceneCache.get(key);
  const img = new Float32Array(LAB_W * LAB_H);
  for (let y = 0; y < LAB_H; y++) for (let x = 0; x < LAB_W; x++) img[y * LAB_W + x] = clamp(SCENES[name]((x + 0.5) / LAB_W, (y + 0.5) / LAB_H, freq), 0, 255);
  if (sceneCache.size > 20) sceneCache.clear();
  sceneCache.set(key, img);
  return img;
}
const at = (img, x, y) => img[clamp(y, 0, LAB_H - 1) * LAB_W + clamp(x, 0, LAB_W - 1)];
function boxBlur(img, r) {
  const tmp = new Float32Array(img.length), out = new Float32Array(img.length), n = 2 * r + 1;
  for (let y = 0; y < LAB_H; y++) for (let x = 0; x < LAB_W; x++) { let s = 0; for (let k = -r; k <= r; k++) s += at(img, x + k, y); tmp[y * LAB_W + x] = s / n; }
  for (let y = 0; y < LAB_H; y++) for (let x = 0; x < LAB_W; x++) { let s = 0; for (let k = -r; k <= r; k++) s += at(tmp, x, y + k); out[y * LAB_W + x] = s / n; }
  return out;
}
function equalise(img) {
  const hist = new Array(256).fill(0);
  for (const v of img) hist[clampByte(v)]++;
  let sum = 0;
  const lo = hist.find(c => c > 0) ?? 0, cdf = hist.map(c => (sum += c));
  return img.map(v => clamp((cdf[clampByte(v)] - lo) / Math.max(1, img.length - lo) * 255, 0, 255));
}
/** Contrast-limited adaptive histogram equalisation: per-tile clipped histograms, mappings blended bilinearly between tile centres. */
function clahe(img, clip, tiles) {
  const tw = LAB_W / tiles, th = LAB_H / tiles, maps = [];
  for (let ty = 0; ty < tiles; ty++) for (let tx = 0; tx < tiles; tx++) {
    const hist = new Array(256).fill(0);
    let count = 0;
    for (let y = Math.floor(ty * th); y < Math.floor((ty + 1) * th); y++) for (let x = Math.floor(tx * tw); x < Math.floor((tx + 1) * tw); x++) { hist[clampByte(img[y * LAB_W + x])]++; count++; }
    const limit = Math.max(1, Math.round(clip * count / 256));
    let excess = 0;
    for (let i = 0; i < 256; i++) if (hist[i] > limit) { excess += hist[i] - limit; hist[i] = limit; }
    const add = excess / 256;
    let sum = 0;
    maps.push(hist.map(c => { sum += c + add; return clamp(sum / Math.max(1, count) * 255, 0, 255); }));
  }
  const out = new Float32Array(img.length);
  for (let y = 0; y < LAB_H; y++) for (let x = 0; x < LAB_W; x++) {
    const fx = clamp(x / tw - 0.5, 0, tiles - 1), fy = clamp(y / th - 0.5, 0, tiles - 1);
    const x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(tiles - 1, x0 + 1), y1 = Math.min(tiles - 1, y0 + 1), ax = fx - x0, ay = fy - y0, v = clampByte(img[y * LAB_W + x]);
    const m = (tx, ty) => maps[ty * tiles + tx][v];
    out[y * LAB_W + x] = (m(x0, y0) * (1 - ax) + m(x1, y0) * ax) * (1 - ay) + (m(x0, y1) * (1 - ax) + m(x1, y1) * ax) * ay;
  }
  return out;
}
const laplace = img => img.map((v, i) => { const x = i % LAB_W, y = (i - x) / LAB_W; return at(img, x - 1, y) + at(img, x + 1, y) + at(img, x, y - 1) + at(img, x, y + 1) - 4 * v; });
const LAB_OPS = {
  equalize: { label: 'Histogram equalisation', aliases: ['equalise', 'histogram_equalization', 'histogram_equalisation', 'he'], params: {}, run: img => equalise(img) },
  clahe: { label: 'CLAHE', params: { clip: [1, 10, 0.5, 3, 'Clip limit'], tiles: [2, 8, 1, 4, 'Tiles per side'] }, primary: 'clip', run: (img, p) => clahe(img, p.clip, Math.round(p.tiles)) },
  gamma: { label: 'Gamma correction', params: { gamma: [0.1, 4, 0.05, 0.5, 'Gamma'] }, primary: 'gamma', run: (img, p) => img.map(v => 255 * (v / 255) ** p.gamma) },
  contrast: { label: 'Contrast and brightness', aliases: ['brightness_contrast', 'linear'], params: { alpha: [0, 3, 0.05, 1.5, 'Contrast'], beta: [-100, 100, 1, 0, 'Brightness'] }, primary: 'alpha', run: (img, p) => img.map(v => clamp(p.alpha * v + p.beta, 0, 255)) },
  log: { label: 'Log transform', params: { c: [10, 80, 1, 45, 'Scale c'] }, primary: 'c', run: (img, p) => img.map(v => clamp(p.c * Math.log(1 + v), 0, 255)) },
  negative: { label: 'Negative', params: {}, run: img => img.map(v => 255 - v) },
  threshold: { label: 'Threshold', params: { t: [0, 255, 1, 128, 'Threshold'] }, primary: 't', run: (img, p) => img.map(v => (v >= p.t ? 255 : 0)) },
  blur: { label: 'Blur (low-pass)', aliases: ['lowpass', 'low_pass', 'smooth', 'average'], params: { radius: [1, 6, 1, 2, 'Radius'] }, primary: 'radius', run: (img, p) => boxBlur(img, Math.round(p.radius)) },
  sharpen: { label: 'Sharpened', aliases: ['unsharp', 'unsharp_mask'], params: { amount: [0, 4, 0.1, 1.5, 'Amount'] }, primary: 'amount', run: (img, p) => { const b = boxBlur(img, 1); return img.map((v, i) => clamp(v + p.amount * (v - b[i]), 0, 255)); } },
  laplacian: { label: 'Laplacian response', params: {}, run: img => laplace(img).map(v => clamp(128 + 2 * v, 0, 255)) },
  laplacian_sharpen: { label: 'Laplacian sharpening', aliases: ['laplacian_sharpening'], params: { alpha: [0, 3, 0.05, 1, 'Strength'] }, primary: 'alpha', run: (img, p) => { const l = laplace(img); return img.map((v, i) => clamp(v - p.alpha * l[i], 0, 255)); } },
  sobel: { label: 'Sobel edges', aliases: ['edges', 'edge_detection'], params: {}, run: img => img.map((_, i) => { const x = i % LAB_W, y = (i - x) / LAB_W; const gx = at(img, x + 1, y - 1) + 2 * at(img, x + 1, y) + at(img, x + 1, y + 1) - at(img, x - 1, y - 1) - 2 * at(img, x - 1, y) - at(img, x - 1, y + 1); const gy = at(img, x - 1, y + 1) + 2 * at(img, x, y + 1) + at(img, x + 1, y + 1) - at(img, x - 1, y - 1) - 2 * at(img, x, y - 1) - at(img, x + 1, y - 1); return clamp(Math.hypot(gx, gy) / 2, 0, 255); }) },
  highpass: { label: 'High-pass', aliases: ['high_pass'], params: { radius: [1, 6, 1, 2, 'Radius'] }, primary: 'radius', run: (img, p) => { const b = boxBlur(img, Math.round(p.radius)); return img.map((v, i) => clamp(Math.abs(v - b[i]) * 4, 0, 255)); } },
  median: { label: 'Median filter', params: {}, run: img => img.map((_, i) => { const x = i % LAB_W, y = (i - x) / LAB_W, w = []; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) w.push(at(img, x + dx, y + dy)); return w.sort((a, b) => a - b)[4]; }) },
  noise: { label: 'Added noise', params: { sigma: [0, 80, 1, 25, 'Noise level'] }, primary: 'sigma', run: (img, p) => { const rand = mulberry32(7); return img.map(v => clamp(v + p.sigma * gaussian(rand), 0, 255)); } }
};
const LAB_OP_NAMES = {};
for (const [name, op] of Object.entries(LAB_OPS)) { LAB_OP_NAMES[name] = name; for (const alias of op.aliases || []) LAB_OP_NAMES[alias] = name; }
const labStats = img => { let lo = 255, hi = 0, sum = 0; for (const v of img) { lo = Math.min(lo, v); hi = Math.max(hi, v); sum += v; } const m = sum / img.length; let s = 0; for (const v of img) s += (v - m) ** 2; return { lo: Math.round(lo), hi: Math.round(hi), mean: m, sd: Math.sqrt(s / img.length) }; };
function bmpUrl(img) {
  const rowSize = Math.ceil(LAB_W / 4) * 4, data = rowSize * LAB_H, off = 54 + 1024, buf = new Uint8Array(off + data), dv = new DataView(buf.buffer);
  buf[0] = 0x42; buf[1] = 0x4d; dv.setUint32(2, off + data, true); dv.setUint32(10, off, true); dv.setUint32(14, 40, true); dv.setInt32(18, LAB_W, true); dv.setInt32(22, LAB_H, true);
  dv.setUint16(26, 1, true); dv.setUint16(28, 8, true); dv.setUint32(34, data, true); dv.setUint32(46, 256, true);
  for (let i = 0; i < 256; i++) { buf[54 + 4 * i] = i; buf[55 + 4 * i] = i; buf[56 + 4 * i] = i; }
  for (let y = 0; y < LAB_H; y++) for (let x = 0; x < LAB_W; x++) buf[off + (LAB_H - 1 - y) * rowSize + x] = clampByte(img[y * LAB_W + x]);
  let bin = '';
  for (let i = 0; i < buf.length; i += 8192) bin += String.fromCharCode(...buf.subarray(i, i + 8192));
  return 'data:image/bmp;base64,' + btoa(bin);
}
const miniHist = (img, color) => {
  const bins = new Array(32).fill(0);
  for (const v of img) bins[Math.min(31, Math.floor(v / 8))]++;
  const peak = Math.max(...bins, 1);
  return '<svg class="sv-minihist" viewBox="0 0 128 40" role="img" aria-label="Histogram">' + bins.map((c, i) => '<rect x="' + (i * 4) + '" y="' + (40 - c / peak * 38).toFixed(1) + '" width="3" height="' + (c / peak * 38).toFixed(1) + '" fill="' + color + '"/>').join('') + '</svg>';
};
define('image_lab', {
  label: 'Image before and after', aliases: ['image_effect', 'image_demo', 'image_processing_demo', 'before_after_image', 'image_example'],
  read(input) {
    const name = norm(input.scene ?? 'low_contrast');
    if (!Object.hasOwn(SCENES, name)) return null;
    const freq = input.freq ?? SCENE_FREQ[name] ?? 1;
    if (!finite(freq) || freq < 1 || freq > 12) return null;
    if (!Array.isArray(input.ops) || input.ops.length < 1 || input.ops.length > 3) return null;
    const ops = [];
    for (const entry of input.ops) {
      const o = typeof entry === 'string' ? { op: entry } : entry;
      const key = o && typeof o === 'object' ? LAB_OP_NAMES[norm(o.op ?? o.type)] : null;
      if (!key) return null;
      const def = LAB_OPS[key], values = {};
      for (const [p, [lo, hi, , initial]] of Object.entries(def.params)) {
        const v = o[p] ?? initial;
        if (!finite(v) || v < lo || v > hi) return null;
        values[p] = v;
      }
      ops.push({ op: key, values });
    }
    let crop = null;
    if (input.pixels) {
      const c = input.pixels === true ? { x: 44, y: 34, size: 5 } : Array.isArray(input.pixels) ? { x: input.pixels[0], y: input.pixels[1], size: input.pixels[2] ?? 5 } : input.pixels;
      if (!c || !Number.isInteger(c.x) || !Number.isInteger(c.y) || !Number.isInteger(c.size ?? 5) || (c.size ?? 5) < 3 || (c.size ?? 5) > 6 || c.x < 0 || c.y < 0 || c.x + (c.size ?? 5) > LAB_W || c.y + (c.size ?? 5) > LAB_H) return null;
      crop = { x: c.x, y: c.y, size: c.size ?? 5 };
    }
    const labels = Array.isArray(input.labels) && input.labels.length <= ops.length + 1 && input.labels.every(l => text(l, 40)) ? input.labels : [];
    return { scene: name, freq, ops, crop, histogram: input.histogram === true, profile: input.profile === true, chain: input.chain === true, labels };
  },
  controls: spec => spec.ops.flatMap((o, i) => { const primary = LAB_OPS[o.op].primary; if (!primary) return []; const [min, max, step, , name] = LAB_OPS[o.op].params[primary]; return [{ name: 'p' + i, label: LAB_OPS[o.op].label + ': ' + name, min, max, step, value: o.values[primary] }]; }),
  body(spec, params) {
    const original = labScene(spec.scene, spec.freq);
    const results = [];
    let current = original;
    spec.ops.forEach((o, i) => {
      const def = LAB_OPS[o.op], values = { ...o.values };
      if (def.primary && finite(params['p' + i])) values[def.primary] = params['p' + i];
      current = def.run(spec.chain ? current : original, values);
      results.push(current);
    });
    const names = ['Original', ...spec.ops.map(o => LAB_OPS[o.op].label)].map((n, i) => spec.labels[i] || n);
    const panels = [original, ...results];
    const box = spec.crop ? '<i class="sv-crop" style="left:' + (spec.crop.x / LAB_W * 100).toFixed(2) + '%;top:' + (spec.crop.y / LAB_H * 100).toFixed(2) + '%;width:' + (spec.crop.size / LAB_W * 100).toFixed(2) + '%;height:' + (spec.crop.size / LAB_H * 100).toFixed(2) + '%"></i>' : '';
    let html = '<div class="sv-lab">' + panels.map((img, i) => '<div><div class="sv-frame-img"><img alt="' + esc(names[i]) + '" src="' + bmpUrl(img) + '">' + box + '</div><span>' + esc(names[i]) + '</span>' + (spec.histogram ? miniHist(img, SERIES(i)) : '') + '</div>').join('') + '</div>';
    if (spec.profile) {
      const row = Math.floor(LAB_H / 2);
      html += plot({ xr: [0, LAB_W - 1], yr: [0, 255], w: 460, h: 200, xl: 'Position along the middle row', yl: 'Intensity', aria: 'Intensity along one row',
        draw: (sx, sy) => panels.map((img, i) => polyline(Array.from({ length: LAB_W }, (_, x) => [sx(x), sy(img[row * LAB_W + x])]), SERIES(i), i ? '' : 'stroke-dasharray="5 4"')).join('') }) + legend(names);
    }
    if (spec.crop) {
      const c = spec.crop, take = img => { const out = []; for (let y = c.y; y < c.y + c.size; y++) for (let x = c.x; x < c.x + c.size; x++) out.push(clampByte(img[y * LAB_W + x])); return out; };
      const before = take(original), after = take(results.at(-1));
      html += '<div class="study-compare"><div><strong>Original pixels (' + c.size + '×' + c.size + ' block, marked on the picture)</strong>' + pixels(before, c.size) + '</div><div><strong>After ' + esc(names.at(-1)) + '</strong>' +
        pixels(after, c.size, { mark: after.map((v, i) => (v !== before[i] ? i : -1)).filter(i => i >= 0) }) + '</div></div>';
    }
    const s0 = labStats(original), s1 = labStats(results.at(-1));
    return html + readout([['Original range', s0.lo + '–' + s0.hi], ['Result range', s1.lo + '–' + s1.hi], ['Contrast (spread) before → after', fmt(s0.sd, 1) + ' → ' + fmt(s1.sd, 1)], ['Mean brightness before → after', fmt(s0.mean, 1) + ' → ' + fmt(s1.mean, 1)]]);
  }
});

define('stepper', {
  label: 'Step by step', aliases: ['step_by_step_simulation', 'step_simulation'],
  read(input) {
    const steps = input.steps;
    return Array.isArray(steps) && steps.length >= 2 && steps.length <= 12 && steps.every(s => s && text(s.title, 80) && text(s.text ?? '', 400) != null) ? { steps: steps.map(s => ({ title: s.title, text: s.text || '' })) } : null;
  },
  controls: spec => [{ name: 'step', label: 'Step', min: 1, max: spec.steps.length, step: 1, value: 1 }],
  body(spec, params) {
    const at = clamp(Math.round(params.step), 1, spec.steps.length);
    return '<ol class="sv-stepper">' + spec.steps.map((s, i) => '<li class="' + (i + 1 === at ? 'now' : i + 1 < at ? 'done' : 'todo') + '"><strong>' + esc(s.title) + '</strong>' + (i + 1 === at && s.text ? '<span>' + esc(s.text) + '</span>' : '') + '</li>').join('') + '</ol>';
  }
});

define('quiz', {
  label: 'Quick check', aliases: ['interactive_quiz'],
  read(input) {
    return text(input.question, 300) && Array.isArray(input.options) && input.options.length >= 2 && input.options.length <= 5 && input.options.every(o => text(o, 160)) && Number.isInteger(input.answer) && input.answer >= 0 && input.answer < input.options.length && text(input.explain ?? '', 400) != null
      ? { question: input.question, options: input.options, answer: input.answer, explain: input.explain || '' } : null;
  },
  body: (spec, params, ctx) => '<p class="sv-q">' + esc(spec.question) + '</p><div class="sv-opts" data-answer="' + spec.answer + '">' + spec.options.map((o, i) => '<button type="button" class="sv-opt' + (!ctx?.live && i === spec.answer ? ' right' : '') + '" data-i="' + i + '">' + esc(o) + '</button>').join('') + '</div><p class="sv-feedback" data-feedback' + (ctx?.live ? ' hidden' : '') + '>' + (!ctx?.live ? 'Answer: ' + esc(spec.options[spec.answer]) + '. ' : '') + esc(spec.explain) + '</p>'
});

define('reveal', {
  label: 'Try it', aliases: ['reveal_answer', 'expandable', 'expandable_explanation'],
  read(input) {
    const q = input.question ?? input.title, a = input.answer ?? input.text;
    return text(q, 300) && text(a, 1200) ? { question: q, answer: a } : null;
  },
  body: (spec, params, ctx) => '<p class="sv-q">' + esc(spec.question) + '</p><details class="sv-details"' + (ctx?.live ? '' : ' open') + '><summary>Show the answer</summary><p>' + esc(spec.answer) + '</p></details>'
});

// ---- machine learning: the student moves the model and watches the error ------------------------------------------
const around = (value, span, name, label) => ({ name, label, min: value - span, max: value + span, step: span / 100, value });
function solveLinear(A, b) {
  const n = b.length, m = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r;
    if (Math.abs(m[p][c]) < 1e-10) return null;
    [m[c], m[p]] = [m[p], m[c]];
    for (let r = 0; r < n; r++) if (r !== c) { const f = m[r][c] / m[c][c]; for (let k = c; k <= n; k++) m[r][k] -= f * m[c][k]; }
  }
  return m.map((row, i) => row[n] / row[i]);
}
const leastSquares = (points, degree) => solveLinear(
  Array.from({ length: degree + 1 }, (_, i) => Array.from({ length: degree + 1 }, (_, j) => points.reduce((s, p) => s + p[0] ** (i + j), 0))),
  Array.from({ length: degree + 1 }, (_, i) => points.reduce((s, p) => s + p[1] * p[0] ** i, 0)));
const pairs = (list, n, { min = 2, max = 60 } = {}) => Array.isArray(list) && list.length >= min && list.length <= max && list.every(p => nums(p, { min: n, max: n, lo: -1e5, hi: 1e5 }));
const padded = values => { const lo = Math.min(...values), hi = Math.max(...values), p = (hi - lo || 1) * 0.12; return [lo - p, hi + p]; };
const dot = (x, y, color, r = 4) => '<circle cx="' + x.toFixed(1) + '" cy="' + y.toFixed(1) + '" r="' + r + '" fill="' + color + '"/>';

define('regression_fit', {
  label: 'Fit it yourself', aliases: ['least_squares', 'linear_regression_fit'],
  read(input) {
    if (!pairs(input.points, 2, { min: 3 })) return null;
    const degree = input.degree === 2 ? 2 : 1;
    if (new Set(input.points.map(p => p[0])).size <= degree) return null;
    const best = leastSquares(input.points, degree);
    return best && best.every(v => finite(v) && Math.abs(v) < 1e7) ? { points: input.points, degree, best, xlabel: label(input.xlabel) || 'x', ylabel: label(input.ylabel) || 'y' } : null;
  },
  controls(spec) {
    const xs = spec.points.map(p => p[0]), ys = spec.points.map(p => p[1]);
    const dy = (Math.max(...ys) - Math.min(...ys)) || 1, dx = (Math.max(...xs) - Math.min(...xs)) || 1;
    return spec.best.map((v, i) => around(v, Math.max(dy / dx ** i, Math.abs(v), 0.5), 'b' + i, ['Intercept b0', 'Slope b1', 'Curvature b2'][i]));
  },
  body(spec, params) {
    const b = spec.best.map((_, i) => params['b' + i]), f = (x, c) => c.reduce((s, v, i) => s + v * x ** i, 0);
    const sse = c => spec.points.reduce((s, p) => s + (p[1] - f(p[0], c)) ** 2, 0);
    const xr = padded(spec.points.map(p => p[0])), yr = padded([...spec.points.map(p => p[1]), ...spec.points.map(p => f(p[0], spec.best))]);
    return plot({
      xr, yr, xl: spec.xlabel, yl: spec.ylabel, aria: 'Data and fitted curve',
      draw: (sx, sy, { m, ih }) => {
        const y = v => clamp(sy(v), m.t, m.t + ih);
        return spec.points.map(p => '<line class="sv-axis" stroke-dasharray="3 3" x1="' + sx(p[0]).toFixed(1) + '" x2="' + sx(p[0]).toFixed(1) + '" y1="' + y(p[1]).toFixed(1) + '" y2="' + y(f(p[0], b)).toFixed(1) + '"/>').join('') +
          polyline(Array.from({ length: 81 }, (_, i) => { const x = xr[0] + (xr[1] - xr[0]) * i / 80; return [sx(x), y(f(x, b))]; }), SERIES(1)) +
          spec.points.map(p => dot(sx(p[0]), y(p[1]), SERIES(0))).join('');
      }
    }) + readout([['Your curve', 'y = ' + fmt(b[0], 3) + b.slice(1).map((v, i) => (v < 0 ? ' − ' : ' + ') + fmt(Math.abs(v), 3) + (i ? 'x²' : 'x')).join('')],
      ['Your squared error', fmt(sse(b), 3)], ['Smallest possible (least squares)', fmt(sse(spec.best), 3)]]);
  }
});

function splitStats(spec, t) {
  const classes = [...new Set(spec.labels)];
  const side = keep => {
    const rows = spec.labels.filter((_, i) => keep(spec.values[i])), n = rows.length;
    const p = classes.map(c => (n ? rows.filter(x => x === c).length / n : 0));
    return { n, counts: classes.map(c => rows.filter(x => x === c).length), gini: n ? 1 - p.reduce((s, v) => s + v * v, 0) : 0, entropy: -p.reduce((s, v) => s + (v ? v * Math.log2(v) : 0), 0) };
  };
  const all = side(() => true), left = side(v => v <= t), right = side(v => v > t);
  const weighted = key => (left.n * left[key] + right.n * right[key]) / all.n;
  return { classes, all, left, right, gain: all.entropy - weighted('entropy'), reduction: all.gini - weighted('gini'), gini: weighted('gini') };
}
define('split_threshold', {
  label: 'Choose the split', aliases: ['decision_split', 'gini_split'],
  read(input) {
    const { values, labels } = input;
    if (!nums(values, { min: 3, max: 60 }) || !Array.isArray(labels) || labels.length !== values.length || !labels.every(l => text(String(l), 20) != null)) return null;
    const names = labels.map(String);
    if (new Set(names).size < 2 || new Set(names).size > 6) return null;
    const spec = { values, labels: names, feature: label(input.feature, 40) || 'feature' };
    const sorted = [...new Set(values)].sort((a, b) => a - b);
    if (sorted.length < 2) return null;
    const mids = sorted.slice(1).map((v, i) => (v + sorted[i]) / 2);
    spec.threshold = finite(input.threshold) ? clamp(input.threshold, sorted[0], sorted.at(-1)) : mids.reduce((a, b) => (splitStats(spec, b).gini < splitStats(spec, a).gini ? b : a));
    return spec;
  },
  controls(spec) { const lo = Math.min(...spec.values), hi = Math.max(...spec.values); return [{ name: 't', label: 'Threshold on ' + spec.feature, min: lo, max: hi, step: (hi - lo) / 200, value: spec.threshold }]; },
  body(spec, params) {
    const s = splitStats(spec, params.t), lo = Math.min(...spec.values), hi = Math.max(...spec.values), x = v => 30 + (v - lo) / (hi - lo) * 400;
    const stack = new Map();
    const dots = spec.values.map((v, i) => { const k = stack.get(v) || 0; stack.set(v, k + 1); return dot(x(v), 72 - k * 11, SERIES(s.classes.indexOf(spec.labels[i])), 5); }).join('');
    const row = (name, side) => '<tr><th>' + esc(name) + '</th>' + side.counts.map(c => '<td>' + c + '</td>').join('') + '<td>' + fmt(side.gini, 3) + '</td><td>' + fmt(side.entropy, 3) + '</td></tr>';
    return '<svg class="sv-svg" viewBox="0 0 460 105" role="img" aria-label="Values and split threshold"><line class="sv-axis" x1="30" x2="430" y1="82" y2="82"/>' + dots +
      '<line class="sv-line" stroke="currentColor" stroke-dasharray="5 4" x1="' + x(params.t).toFixed(1) + '" x2="' + x(params.t).toFixed(1) + '" y1="8" y2="86"/><text class="sv-tick" x="30" y="98">' + fmt(lo, 3) + '</text><text class="sv-tick" x="430" y="98" text-anchor="end">' + fmt(hi, 3) + '</text><text class="sv-note" x="' + x(params.t).toFixed(1) + '" y="98" text-anchor="middle">' + fmt(params.t, 2) + '</text></svg>' +
      legend(s.classes) + '<table class="sv-table"><thead><tr><th></th>' + s.classes.map(c => '<th>' + esc(c) + '</th>').join('') + '<th>Gini</th><th>Entropy</th></tr></thead><tbody>' +
      row('All', s.all) + row('≤ ' + fmt(params.t, 2), s.left) + row('> ' + fmt(params.t, 2), s.right) + '</tbody></table>' +
      readout([['Information gain', fmt(s.gain, 3) + ' bits'], ['Gini reduction', fmt(s.reduction, 3)]]);
  }
});

const sigmoid = z => 1 / (1 + Math.exp(-z));
define('logistic_curve', {
  label: 'Logistic regression', aliases: ['sigmoid_fit', 'logistic_regression'],
  read(input) {
    const b0 = input.b0 ?? 0, b1 = input.b1 ?? 1, points = input.points ?? [];
    if (![b0, b1].every(v => finite(v) && Math.abs(v) < 1e4) || !b1) return null;
    if (!Array.isArray(points) || (points.length && !(pairs(points, 2, { min: 1 }) && points.every(p => p[1] === 0 || p[1] === 1)))) return null;
    return { b0, b1, points, threshold: finite(input.threshold) ? clamp(input.threshold, 0.05, 0.95) : 0.5, xlabel: label(input.xlabel) || 'x' };
  },
  controls: spec => [around(spec.b0, Math.max(4, Math.abs(spec.b0)), 'b0', 'Intercept b0'), around(spec.b1, Math.max(1, Math.abs(spec.b1)), 'b1', 'Weight b1'), { name: 't', label: 'Decision threshold', min: 0.05, max: 0.95, step: 0.05, value: spec.threshold }],
  body(spec, params) {
    const { b0, b1, t } = params, mid = -spec.b0 / spec.b1, wide = 6 / Math.abs(spec.b1);
    const xr = spec.points.length > 1 ? padded(spec.points.map(p => p[0])) : [mid - wide, mid + wide];
    const edge = b1 ? (Math.log(t / (1 - t)) - b0) / b1 : NaN, p = x => sigmoid(b0 + b1 * x);
    const rows = [['Decision boundary', finite(edge) ? spec.xlabel + ' = ' + fmt(edge, 3) : 'none (weight is zero)']];
    if (spec.points.length) {
      const right = spec.points.filter(q => Number(p(q[0]) >= t) === q[1]).length;
      const loss = -spec.points.reduce((s, q) => s + (q[1] ? Math.log(Math.max(1e-12, p(q[0]))) : Math.log(Math.max(1e-12, 1 - p(q[0])))), 0) / spec.points.length;
      rows.push(['Correct', right + ' of ' + spec.points.length], ['Binary cross-entropy', fmt(loss, 4)]);
    }
    return plot({
      xr, yr: [-0.08, 1.08], xl: spec.xlabel, yl: 'P(y = 1)', aria: 'Sigmoid curve',
      draw: (sx, sy, { m, ih }) => '<line class="sv-axis" stroke-dasharray="4 3" x1="' + sx(xr[0]).toFixed(1) + '" x2="' + sx(xr[1]).toFixed(1) + '" y1="' + sy(t).toFixed(1) + '" y2="' + sy(t).toFixed(1) + '"/>' +
        (finite(edge) && edge >= xr[0] && edge <= xr[1] ? '<line class="sv-axis" stroke-dasharray="4 3" x1="' + sx(edge).toFixed(1) + '" x2="' + sx(edge).toFixed(1) + '" y1="' + m.t + '" y2="' + (m.t + ih) + '"/>' : '') +
        polyline(Array.from({ length: 101 }, (_, i) => { const x = xr[0] + (xr[1] - xr[0]) * i / 100; return [sx(x), sy(p(x))]; }), SERIES(0)) +
        spec.points.map(q => dot(sx(q[0]), sy(q[1]), SERIES(Number(p(q[0]) >= t) === q[1] ? 2 : 4), 5)).join('')
    }) + readout(rows);
  }
});

define('gradient_descent', {
  label: 'Gradient descent', aliases: ['learning_rate'],
  read(input) {
    const fn = typeof input.fn === 'string' && compileExpr(input.fn, ['x']);
    const start = input.start ?? 4, rate = input.rate ?? 0.1, x0 = input.xmin ?? -5, x1 = input.xmax ?? 5;
    if (!fn || ![start, rate, x0, x1].every(finite) || x1 <= x0 || rate <= 0 || rate > 100 || Math.abs(x0) > 1e4 || Math.abs(x1) > 1e4) return null;
    return { fn: input.fn, start: clamp(start, x0, x1), rate, x0, x1, steps: Number.isInteger(input.steps) ? clamp(input.steps, 1, 40) : 8 };
  },
  controls: spec => [{ name: 'rate', label: 'Learning rate', min: spec.rate / 10, max: spec.rate * 12, step: spec.rate / 10, value: spec.rate }, { name: 'steps', label: 'Steps taken', min: 0, max: 40, step: 1, value: spec.steps }, { name: 'start', label: 'Starting x', min: spec.x0, max: spec.x1, step: (spec.x1 - spec.x0) / 100, value: spec.start }],
  body(spec, params) {
    const fn = compileExpr(spec.fn, ['x']), f = x => fn({ x }), h = (spec.x1 - spec.x0) * 1e-5, slope = x => (f(x + h) - f(x - h)) / (2 * h);
    const path = [params.start];
    for (let i = 0; i < Math.round(params.steps); i++) { const next = path.at(-1) - params.rate * slope(path.at(-1)); if (!finite(next) || Math.abs(next) > 1e6) break; path.push(next); }
    const curve = Array.from({ length: 121 }, (_, i) => { const x = spec.x0 + (spec.x1 - spec.x0) * i / 120; return [x, f(x)]; }).filter(p => finite(p[1]));
    const yr = padded(curve.length ? curve.map(p => p[1]) : [0, 1]), end = path.at(-1);
    return plot({
      xr: [spec.x0, spec.x1], yr, xl: 'x', yl: 'loss f(x)', aria: 'Gradient descent on ' + spec.fn,
      draw: (sx, sy, { m, iw, ih }) => {
        const at = x => [clamp(sx(x), m.l, m.l + iw), clamp(sy(finite(f(x)) ? f(x) : yr[1]), m.t, m.t + ih)];
        return polyline(curve.map(p => [sx(p[0]), clamp(sy(p[1]), m.t, m.t + ih)]), SERIES(0)) + polyline(path.map(at), SERIES(1), 'stroke-dasharray="3 3"') + path.map((x, i) => dot(...at(x), SERIES(1), i === path.length - 1 ? 6 : 3)).join('');
      }
    }) + readout([['f(x)', spec.fn], ['x after ' + (path.length - 1) + ' steps', fmt(end, 4)], ['Loss', fmt(f(end), 4)], ['Gradient', fmt(slope(end), 4)],
      ['Behaviour', path.length > 1 && f(end) > f(path[0]) ? 'diverging: the rate is too large' : Math.abs(slope(end)) < 0.05 ? 'at a flat point' : 'still going downhill']]);
  }
});

const ACTIVATIONS = { sigmoid, relu: z => Math.max(0, z), tanh: Math.tanh, step: z => (z >= 0 ? 1 : 0), linear: z => z };
define('neuron', {
  label: 'One neuron', aliases: ['perceptron'],
  read(input) {
    const { inputs, weights } = input, bias = input.bias ?? 0;
    if (!nums(inputs, { max: 5 }) || !nums(weights, { min: inputs.length, max: inputs.length, lo: -1e3, hi: 1e3 }) || !finite(bias) || Math.abs(bias) > 1e3) return null;
    return { inputs, weights, bias, activation: Object.hasOwn(ACTIVATIONS, input.activation) ? input.activation : 'sigmoid' };
  },
  controls: spec => [...spec.weights.map((w, i) => around(w, Math.max(2, Math.abs(w)), 'w' + i, 'Weight w' + (i + 1))), around(spec.bias, Math.max(3, Math.abs(spec.bias)), 'bias', 'Bias b')],
  body(spec, params) {
    const w = spec.weights.map((_, i) => params['w' + i]), z = spec.inputs.reduce((s, x, i) => s + x * w[i], params.bias), g = ACTIVATIONS[spec.activation];
    const span = Math.max(6, Math.abs(z) * 1.3), curve = Array.from({ length: 161 }, (_, i) => { const v = -span + 2 * span * i / 160; return [v, g(v)]; });
    const table = '<table class="sv-table"><thead><tr><th>Input x</th><th>Weight w</th><th>x · w</th></tr></thead><tbody>' + spec.inputs.map((x, i) => '<tr><td>' + fmt(x, 3) + '</td><td>' + fmt(w[i], 3) + '</td><td>' + fmt(x * w[i], 3) + '</td></tr>').join('') + '</tbody></table>';
    return table + plot({ xr: [-span, span], yr: padded(curve.map(p => p[1])), xl: 'weighted sum z', yl: spec.activation + '(z)', aria: 'Activation function', draw: (sx, sy) => polyline(curve.map(p => [sx(p[0]), sy(p[1])]), SERIES(0)) + dot(sx(z), sy(g(z)), SERIES(1), 6) }) +
      readout([['z = Σ w·x + b', fmt(z, 4)], ['Output ' + spec.activation + '(z)', fmt(g(z), 4)]]);
  }
});

/** The part of the line a·x + b·y = c inside the box, as two points (or null). */
function clipLine(a, b, c, xr, yr) {
  const hits = [];
  if (Math.abs(b) > 1e-9) for (const x of xr) { const y = (c - a * x) / b; if (y >= yr[0] && y <= yr[1]) hits.push([x, y]); }
  if (Math.abs(a) > 1e-9) for (const y of yr) { const x = (c - b * y) / a; if (x > xr[0] && x < xr[1]) hits.push([x, y]); }
  return hits.length >= 2 ? [hits[0], hits.at(-1)] : null;
}
define('margin_classifier', {
  label: 'Maximum margin', aliases: ['svm_margin', 'svm'],
  read(input) {
    const { points, w } = input, b = input.b ?? 0;
    if (!pairs(points, 3, { max: 60 }) || !nums(w, { min: 2, max: 2, lo: -1e3, hi: 1e3 }) || !finite(b) || (!w[0] && !w[1])) return null;
    return { points: points.map(p => [p[0], p[1], p[2] > 0 ? 1 : -1]), w, b };
  },
  controls: spec => { const s = Math.max(1, Math.abs(spec.w[0]), Math.abs(spec.w[1])); return [around(spec.w[0], s, 'w1', 'Weight w1'), around(spec.w[1], s, 'w2', 'Weight w2'), around(spec.b, Math.max(3, Math.abs(spec.b)), 'b', 'Bias b')]; },
  body(spec, params) {
    const { w1, w2, b } = params, norm = Math.hypot(w1, w2), margins = spec.points.map(p => p[2] * (w1 * p[0] + w2 * p[1] + b));
    const xr = padded(spec.points.map(p => p[0])), yr = padded(spec.points.map(p => p[1]));
    return plot({
      xr, yr, xl: 'x1', yl: 'x2', aria: 'Separating line and margins',
      draw: (sx, sy) => [0, 1, -1].map(k => { const seg = clipLine(w1, w2, k - b, xr, yr); return seg ? '<line class="sv-line" stroke="currentColor"' + (k ? ' stroke-dasharray="5 4" opacity=".6"' : '') + ' x1="' + sx(seg[0][0]).toFixed(1) + '" y1="' + sy(seg[0][1]).toFixed(1) + '" x2="' + sx(seg[1][0]).toFixed(1) + '" y2="' + sy(seg[1][1]).toFixed(1) + '"/>' : ''; }).join('') +
        spec.points.map((p, i) => (Math.abs(margins[i] - 1) < 0.06 ? '<circle fill="none" stroke="currentColor" cx="' + sx(p[0]).toFixed(1) + '" cy="' + sy(p[1]).toFixed(1) + '" r="9"/>' : '') + dot(sx(p[0]), sy(p[1]), SERIES(p[2] > 0 ? 0 : 1), 5)).join('')
    }) + legend(['class +1', 'class −1']) + readout([['Margin width 2 / ‖w‖', norm ? fmt(2 / norm, 4) : 'undefined'], ['Misclassified', String(margins.filter(m => m <= 0).length)], ['Inside the margin', String(margins.filter(m => m > 0 && m < 0.999).length)],
      ['Hard margin satisfied', margins.every(m => m >= 0.999) ? 'yes (every y(w·x + b) ≥ 1)' : 'no']]);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// Reading, rendering, running
// ---------------------------------------------------------------------------------------------------------------------
const norm = type => String(type ?? '').trim().replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().replace(/[\s-]+/g, '_');

export function readVisual(json) {
  if (typeof json !== 'string' || json.length > 12000) return null;
  let input;
  try { input = JSON.parse(json); } catch { return null; }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const def = Object.hasOwn(REG, norm(input.type)) ? REG[norm(input.type)] : null;
  if (!def) return null;
  let spec;
  try { spec = def.read(input); } catch { spec = null; }
  if (!spec) return null;
  return { ...spec, type: def.type, title: label(input.title, 120), caption: label(input.caption, 300), interactive: input.interactive !== false };
}

/** Why a visual JSON was refused, in words a model can act on (used to ask it for a corrected block). */
export function explainVisual(json) {
  let input;
  try { input = JSON.parse(json); } catch { return 'the block is not valid JSON'; }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'the block is not a JSON object';
  const key = norm(input.type);
  if (!Object.hasOwn(REG, key)) return `unknown type "${String(input.type).slice(0, 30)}" (the only types are: ${VISUAL_CANONICAL.join(', ')})`;
  return `type "${REG[key].type}" rejected its values (a value out of range, a wrong array length, an unknown option or a missing key): ${String(json).replace(/s+/g, ' ').slice(0, 200)}`;
}

const controlsOf = spec => (REG[spec.type].controls?.(spec) ?? []).map(c => c.value === undefined ? { ...c, value: spec.params?.[c.name] } : c);
const initial = (spec, controls) => Object.fromEntries(controls.map(c => [c.name, clamp(c.value ?? c.min, c.min, c.max)]));

export function renderVisual(json, interactive = true, math) {
  const spec = readVisual(json);
  if (!spec) return '<p class="study-visual-unavailable">This visual could not be drawn. The explanation above it still holds.</p>';
  const def = REG[spec.type], controls = controlsOf(spec), params = initial(spec, controls);
  const live = interactive && spec.interactive && (controls.length > 0 || ['quiz', 'reveal'].includes(def.type));
  const form = live && controls.length ? '<div class="study-controls">' + controls.map(c => '<label>' + esc(c.label) + (c.unit ? ' (' + esc(c.unit) + ')' : '') + '<span class="sv-val" data-val>' + fmt(c.value ?? c.min, 3) + '</span><input type="range" name="' + esc(c.name) + '" min="' + c.min + '" max="' + c.max + '" step="' + c.step + '" value="' + clamp(c.value ?? c.min, c.min, c.max) + '"></label>').join('') + '<button type="button" data-reset>Reset</button></div>' : '';
  const stored = live ? ' data-study-visual="' + esc(JSON.stringify({ ...spec })) + '"' : '';
  return '<figure class="study-visual sv-' + esc(def.type) + '"' + stored + '><figcaption>' + esc(spec.title || def.label) + '</figcaption>' + form +
    '<div class="sv-body" data-sv-body>' + def.body(spec, params, { math, live }) + '</div>' + (spec.caption ? '<p class="sv-caption">' + esc(spec.caption) + '</p>' : '') + '</figure>';
}

// ---- demonstration clips: the pictures of a practical demonstration, played like a GIF, with what was said ---------
const CLIP_SRC = /^images\/[\w.-]+$/;
/**
 * A ```clip block -> its pictures. Without a script (PDF, print) they stand as a strip of the main pictures with the speech under
 * each; `bindClips` turns the strip into a player that also runs the in-between stills.
 */
export function renderClip(json, interactive = true, imageSrc = src => src) {
  let spec;
  try { spec = JSON.parse(json); } catch { return ''; }
  const shots = (Array.isArray(spec?.shots) ? spec.shots : []).filter(s => s && CLIP_SRC.test(s.src) && (interactive || !s.tween)).slice(0, 200);
  if (!shots.length) return '';
  return '<figure class="v2s-clip"' + (interactive ? ' data-clip' : '') + '><figcaption>' + esc(label(spec.title, 120) || 'Demonstration') + '</figcaption><div class="clip-reel">' +
    shots.map(s => '<div class="clip-shot' + (s.tween ? ' tween' : '') + '"><img alt="Demonstration at ' + esc(label(s.at, 12)) + '" src="' + esc(imageSrc(s.src)) + '"><p><b>' + esc(label(s.at, 12)) + '</b> ' + esc(label(s.say, 400)) + '</p></div>').join('') +
    '</div></figure>';
}

export function bindClips(root) {
  for (const figure of root.querySelectorAll('[data-clip]')) {
    if (figure.dataset.bound) continue;
    figure.dataset.bound = 'true';
    const shots = [...figure.querySelectorAll('.clip-shot')];
    if (shots.length < 2) continue;
    const doc = figure.ownerDocument;
    const controls = doc.createElement('div'), say = doc.createElement('p'), play = doc.createElement('button'), bar = doc.createElement('input');
    controls.className = 'clip-controls'; say.className = 'clip-say';
    play.type = 'button'; play.textContent = 'Play';
    bar.type = 'range'; bar.min = 0; bar.max = shots.length - 1; bar.step = 1; bar.value = 0; bar.setAttribute('aria-label', 'Position in the demonstration');
    controls.append(play, bar);
    figure.append(controls, say);
    figure.classList.add('clip-live');
    let at = 0, timer = null;
    const show = i => {
      at = i;
      shots.forEach((s, k) => s.classList.toggle('now', k === i));
      bar.value = i;
      let k = i;
      while (k > 0 && shots[k].classList.contains('tween')) k--;
      say.innerHTML = shots[k].querySelector('p').innerHTML;
    };
    const stop = () => { clearInterval(timer); timer = null; play.textContent = 'Play'; };
    const pace = shots.some(s => s.classList.contains('tween')) ? 500 : 1600;
    play.addEventListener('click', () => {
      if (timer) return stop();
      play.textContent = 'Pause';
      if (at >= shots.length - 1) show(0);
      timer = setInterval(() => { if (!figure.isConnected || at >= shots.length - 1) return stop(); show(at + 1); }, pace);
    });
    bar.addEventListener('input', () => { stop(); show(Number(bar.value)); });
    show(0);
  }
}

/** Wire sliders, resets, quizzes and demonstration clips. Safe to call twice. Runs in the page, also in exported HTML. */
export function bindVisuals(root) {
  for (const figure of root.querySelectorAll('[data-study-visual]')) {
    if (figure.dataset.bound) continue;
    figure.dataset.bound = 'true';
    let spec;
    try { spec = JSON.parse(figure.dataset.studyVisual); } catch { continue; }
    const def = REG[spec.type];
    if (!def) continue;
    const sliders = [...figure.querySelectorAll('input[type=range]')], target = figure.querySelector('[data-sv-body]');
    const update = () => {
      const params = Object.fromEntries(sliders.map(input => [input.name, Number(input.value)]));
      sliders.forEach(input => { const v = input.parentElement.querySelector('[data-val]'); if (v) v.textContent = String(Math.round(Number(input.value) * 1000) / 1000); });
      target.innerHTML = def.body(spec, params, { live: true });
    };
    if (sliders.length) {
      figure.addEventListener('input', update);
      figure.querySelector('[data-reset]')?.addEventListener('click', () => { for (const input of sliders) input.value = input.defaultValue; update(); });
      update();
    }
    figure.addEventListener('click', event => {
      const option = event.target.closest?.('.sv-opt');
      if (!option) return;
      const group = option.parentElement, answer = Number(group.dataset.answer), feedback = figure.querySelector('[data-feedback]');
      for (const button of group.children) button.classList.remove('right', 'wrong');
      option.classList.add(Number(option.dataset.i) === answer ? 'right' : 'wrong');
      if (feedback) { feedback.hidden = false; feedback.textContent = (Number(option.dataset.i) === answer ? 'Correct. ' : 'Not quite. ') + (spec.explain || ''); }
    });
  }
  bindClips(root);
}

/**
 * The code embedded in an exported page: this whole file, as a module, plus the call that wires every visual.
 * (The module source is read from where it was loaded from; tests pass it in.)
 */
export async function visualRuntime(source) {
  const code = source ?? await (await fetch(import.meta.url)).text();
  // a classic script (a module cannot load from file://), wrapped so it leaves no globals; one copy is shared by a whole library
  return '(function(){\n' + code.replace(/^export (async )?(function|const|class)/gm, '$1$2').replace(/import\.meta\.url/g, "''").replace(/<\/script/gi, '<\\/script') + '\nbindVisuals(document);\n})();';
}

/** Compact list of what a ```visual block may hold, for prompts (keep short: it is paid for on every request). */
export const VISUAL_GUIDE_BASE = `VISUAL BLOCKS. Put a fenced block tagged visual, holding ONE JSON object, right after the sentence it explains. The extension validates, calculates, draws and makes it interactive: give only parameters, never arrays the app can compute, never HTML, SVG or code. Add "title" (short) and optionally "caption" (what to notice). Use the lecture's own values when known; call invented values illustrative.
Maths: equation_steps{steps:["tex",{tex,note}]} | matrix{matrix} | matrix_operation{op:add|subtract|multiply|hadamard|transpose|scale|determinant,a,b,k} | function_plot{fn:"a*sin(b*x)",params:{a:[min,max,start],b:[..]},xmin,xmax,fns:[..]} | surface_plot{fn:"x^2+y^2",xr,yr} | numerical_calculator{expr:"m*a",vars:{m:[min,max,start,"unit"]},result:"F"} | vector_diagram{vectors:[{x,y,label}],sum} | vector_decomposition{magnitude,angle} | coordinate_plane{points:[{x,y,label}],lines:[{x1,y1,x2,y2}]} | number_line{min,max,points:[{value,label}],intervals:[{from,to}]}
Statistics: histogram{values,frequencies} or {data,bins} or {pixels} | bar_chart{labels,values|series:[{name,values}]} | line_chart{labels|x,series} | scatter_plot{points:[[x,y]]} or {r:0.8} | box_plot{groups:[{name,values}]} | normal_distribution{mu,sigma,shade:[a,b]} | probability_distribution{kind:binomial|poisson,n,p,lambda}
Images (PREFER image_lab for any image-processing idea: it draws a picture, runs the real algorithm and shows original / result side by side): image_lab{scene:low_contrast|landscape|dark|bright|window|edge|gratings|checkerboard|sine|gradient|shapes,ops:["clahe"|"equalize"|{op:"gamma",gamma:0.5}|blur|sharpen|laplacian|laplacian_sharpen|sobel|highpass|median|noise|threshold|negative|log|contrast] (1-3, each applied to the original; chain:true applies them in order),histogram:true,profile:true,pixels:{x,y,size:3-6}} | pixel_grid{pixels,width} | brightness_contrast{pixels,alpha,beta} | gamma_correction{pixels,gamma} | laplacian_sharpening{pixels,alpha} | convolution{image:[[..]],kernel:[[..]],scale} | before_after{before,after,width} | noise_simulator{pixels,width,kind:gaussian|salt_pepper} | colour_mixer{rgb:[r,g,b]} | frequency_filter{components:[{f,a}],mode:lowpass|highpass}   (pixels are integers 0-255)
Engineering: robot_arm{links:[l1,l2],angles:[a1,a2]} | free_body_diagram{forces:[{label,magnitude,angle}]} | control_block{blocks:["Controller","Plant"],sensor:"Sensor",input:"r(t)",output:"y(t)"} | signal_plot{kind:sine|square|sawtooth|triangle,amplitude,frequency,phase} | circuit_diagram{topology:series|parallel,elements:[{type:R|C|L,value,label}],voltage} | mass_spring_damper{m,k,c}
General: comparison_grid{columns:[{title,matrix|items|text,formula}]} (2-4 columns) | process_flow{steps:["..",{title,text}]} | flowchart{nodes:[{id,label,shape:decision}],edges:[[from,to,label]]} | timeline{events:[{when,title,text}]} | concept_diagram{center,nodes:[{label,note}]} | data_table{columns,rows} | stepper{steps:[{title,text}]} | quiz{question,options,answer:index,explain} | reveal{question,answer}
Learning (interactive: the student moves sliders): regression_fit{points:[[x,y]],degree:1|2,xlabel,ylabel} (least squares and residuals) | split_threshold{values:[..],labels:["A",..],feature,threshold} (Gini, entropy, information gain) | logistic_curve{b0,b1,points:[[x,0|1]],threshold} (cross-entropy, boundary) | gradient_descent{fn:"(x-3)^2",start,rate,xmin,xmax} | neuron{inputs:[..],weights:[..],bias,activation:sigmoid|relu|tanh|step} | margin_classifier{points:[[x1,x2,1|-1]],w:[a,b],b} (SVM margin)
Example: {"type":"gamma_correction","pixels":[30,90,160,230],"gamma":0.6,"title":"Gamma 0.6 lifts the shadows"}`;

/** The 3D library: sent to the note writer ONLY for lectures about spatial things (see needs3d in prompts.js), always to the assistant. */
export const VISUAL_GUIDE_3D = `3D (rotatable; ONLY for an idea that is three-dimensional and hard to picture flat: rotations and coordinate frames, robot arms and their workspaces, surfaces z = f(x, y), paths in space, 3D vectors / forces, solid shapes. Never when a 2D visual or a sentence explains it; at most one per topic, most topics need none):
surface_3d{fn:"sin(x)*cos(y)",xr,yr,params} | curve_3d{x:"cos(t)",y:"sin(t)",z:"t/4",tr:[0,12]} | vectors_3d{vectors:[{x,y,z,label,from}],points:[[x,y,z]],frames:[{label:"B",rx,ry,rz (degrees),order:"xyz"}]} | arm_3d{dh:[{joint:"R"|"P",theta,d,a,alpha (degrees),range:[min,max],label}],tool} (serial arm from its DH table, a slider per joint, shows the tool position) | solid_3d{shapes:[{kind:box|cylinder|cone|sphere,size:[x,y,z] (box),r,h,inner (hollow),r2 (cone top),sweep (degrees),at:[x,y,z],label}]} (shapes and workspaces: Cartesian box, cylindrical hollow cylinder, spherical shell)`;
export const VISUAL_GUIDE = VISUAL_GUIDE_BASE + '\n' + VISUAL_GUIDE_3D;

/** Types the app can draw, for validation messages and tests. */
export const VISUAL_TYPES = Object.keys(REG);
export const VISUAL_CANONICAL = [...new Set(Object.values(REG).map(def => def.type))];

export const VISUAL_CSS = `
.v2s-clip { margin: 1.1rem 0; padding: .7rem .8rem; border: 1px solid #b9c5cb; border-radius: 6px; break-inside: avoid-page; }
.v2s-clip figcaption { font-weight: 700; margin: 0 0 .5rem; text-align: left; font-size: 1em; color: inherit; }
.v2s-clip .clip-reel { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.v2s-clip .clip-shot { break-inside: avoid; }
.v2s-clip .clip-shot img { width: 100%; display: block; margin: 0; }
.v2s-clip .clip-shot p, .v2s-clip .clip-say { margin: .3rem 0 0; font-size: .82em; }
.v2s-clip .clip-shot.tween { display: none; }
.v2s-clip.clip-live .clip-reel { display: block; }
.v2s-clip.clip-live .clip-shot { display: none; }
.v2s-clip.clip-live .clip-shot.now { display: block; }
.v2s-clip.clip-live .clip-shot img { max-height: 420px; object-fit: contain; }
.v2s-clip.clip-live .clip-shot p { display: none; }
.v2s-clip .clip-controls { display: flex; gap: .7rem; align-items: center; margin-top: .5rem; }
.v2s-clip .clip-controls input { flex: 1; }
.v2s-clip .clip-controls button { font: inherit; font-size: .85em; padding: .25rem .9rem; cursor: pointer; }
.v2s-clip .clip-say { min-height: 3.2em; font-size: .92em; }
@media print { .v2s-clip.clip-live .clip-reel { display: grid; } .v2s-clip.clip-live .clip-shot { display: block; } .v2s-clip.clip-live .clip-shot.tween { display: none; } .v2s-clip.clip-live .clip-shot p { display: block; } .v2s-clip .clip-controls, .v2s-clip .clip-say { display: none; } }
.study-visual { --sv-1:#2f6db5; --sv-2:#d9731a; --sv-3:#3c8d5a; --sv-4:#8a5bb5; --sv-5:#c2415b; --sv-6:#7b8a94; --sv-paper:#fff; margin: 1.1rem 0; padding: .85rem 1rem 1rem; border: 1px solid #b9c5cb; border-top: 4px solid var(--sv-1); border-radius: 6px; color: #15222c; background: #f8fafb; break-inside: avoid; }
.study-visual figcaption { margin: 0 0 .6rem; font-weight: 700; font-size: 1em; color: inherit; }
.study-visual .sv-caption { margin: .6rem 0 0; font-size: .88em; color: #44545e; }
.study-controls { display: flex; flex-wrap: wrap; gap: .5rem 1.2rem; align-items: end; margin-bottom: .75rem; padding-bottom: .65rem; border-bottom: 1px dashed #b9c5cb; }
.study-controls label { text-transform: none; letter-spacing: 0; display: grid; grid-template-columns: 1fr auto; gap: .1rem .6rem; min-width: 11rem; font-size: .86em; font-weight: 600; }
.study-controls label input { grid-column: 1 / -1; width: 100%; accent-color: var(--sv-1); }
.study-controls .sv-val { font-variant-numeric: tabular-nums; font-weight: 500; color: #44545e; }
.study-controls button { font: inherit; font-size: .82em; padding: .25rem .7rem; border: 1px solid #81939c; border-radius: 4px; background: #fff; color: inherit; cursor: pointer; }
.study-controls button:hover { background: #e8eef1; }
.study-compare { display: flex; flex-wrap: wrap; gap: .7rem 1.2rem; align-items: start; margin-bottom: .5rem; }
.study-compare > div { min-width: 0; }
.sv-card { flex: 1 1 11rem; padding: .5rem .7rem; border: 1px solid #cfd8dc; border-radius: 5px; background: #fff; }
.sv-card ul { margin: .3rem 0 0; padding-left: 1.1rem; }
.study-pixels { display: grid; grid-template-columns: repeat(var(--pixel-columns), minmax(1.7rem, 2.5rem)); gap: 2px; overflow-x: auto; margin-top: .25rem; }
.study-pixels span { color: var(--ink); background: rgb(var(--shade) var(--shade) var(--shade)); padding: .3rem 0; text-align: center; font-size: .78em; font-variant-numeric: tabular-nums; }
.study-pixels span.sv-hit, .study-matrix td.sv-hit { outline: 2px solid var(--sv-2); outline-offset: -2px; }
.study-matrix { display: table; width: auto; margin: .3rem 0; border-collapse: collapse; border-left: 2px solid currentColor; border-right: 2px solid currentColor; border-radius: 4px; background: #fff; }
.study-matrix td { min-width: 2.2ch; text-align: center; padding: .2rem .55rem; border: 0; font-variant-numeric: tabular-nums; }
.study-matrix td.sv-hit { background: #fdecd2; font-weight: 700; }
.study-parameters { margin: .5rem 0 0; font-size: .86em; color: #33444e; overflow-wrap: anywhere; }
.sv-svg { display: block; width: 100%; max-width: 860px; height: auto; margin: 0 auto; color: #15222c; }
.sv-body:has(> .sv-fit) { overflow-x: auto; }
/* box diagrams grow with the page (full screen uses the room) and, in a narrow window, keep readable text and scroll sideways */
.sv-svg.sv-fit { max-width: calc(var(--sv-w) * 1.6); min-width: min(calc(var(--sv-w) * .62), 640px); }
.sv-svg.sv-square { max-width: 320px; }
.sv-grid { stroke: #dde4e8; stroke-width: 1; } .sv-axis { stroke: #51636d; stroke-width: 1.3; } .sv-frame { fill: none; stroke: #8a9ba4; stroke-width: 1; }
.sv-tick { font: 11px/1 ui-sans-serif, system-ui, sans-serif; fill: #51636d; } .sv-label { font: 600 12px ui-sans-serif, system-ui, sans-serif; fill: #33444e; } .sv-note { font: 600 12.5px ui-sans-serif, system-ui, sans-serif; fill: currentColor; }
.sv-line { stroke-width: 2.4; stroke-linejoin: round; }
.sv-legend { display: flex; flex-wrap: wrap; gap: .3rem 1rem; margin: .4rem 0 0; font-size: .84em; } .sv-legend i { display: inline-block; width: .8em; height: .8em; margin-right: .35em; border-radius: 2px; }
.sv-read { display: flex; flex-wrap: wrap; gap: .3rem 1.6rem; margin: .6rem 0 0; font-size: .88em; } .sv-read > div { display: flex; gap: .5rem; } .sv-read dt { color: #44545e; } .sv-read dd { margin: 0; font-weight: 700; font-variant-numeric: tabular-nums; }
.sv-eq { display: flex; flex-wrap: wrap; align-items: center; gap: .4rem .8rem; } .sv-op { font-size: 1.3em; font-weight: 600; }
.sv-steps { margin: 0; padding-left: 1.3rem; } .sv-steps li { margin: .35rem 0; } .sv-steps p { margin: .1rem 0 0; font-size: .9em; color: #44545e; }
.sv-table { width: auto; margin: .5rem 0 0; border-collapse: collapse; font-size: .9em; } .sv-table th, .sv-table td { border: 1px solid #b9c5cb; padding: .25rem .6rem; text-align: left; } .sv-table thead th { background: #eaf0f2; }
.sv-mix { display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; } .sv-swatch { display: inline-block; width: 1.3rem; height: 1.3rem; border: 1px solid #51636d; border-radius: 3px; vertical-align: middle; } .sv-swatch.sv-big { width: 6rem; height: 6rem; border-radius: 8px; }
.sv-chans { display: grid; grid-template-columns: repeat(2, auto); gap: .3rem 1.2rem; font-variant-numeric: tabular-nums; } .sv-chan { display: flex; align-items: center; gap: .4rem; }
.sv-flow { display: flex; flex-wrap: wrap; gap: .5rem; list-style: none; margin: 0; padding: 0; counter-reset: flow; }
.sv-flow li { counter-increment: flow; position: relative; flex: 1 1 9rem; padding: .55rem .7rem .55rem 2rem; border: 1px solid #b9c5cb; border-radius: 5px; background: #fff; }
.sv-flow li::before { content: counter(flow); position: absolute; left: .55rem; top: .55rem; width: 1.1rem; height: 1.1rem; border-radius: 50%; background: var(--sv-1); color: #fff; font-size: .72em; display: grid; place-items: center; }
.sv-flow li span, .sv-timeline span, .sv-stepper span { display: block; font-size: .88em; color: #44545e; }
.sv-timeline { list-style: none; margin: 0; padding: 0 0 0 .3rem; border-left: 2px solid var(--sv-1); } .sv-timeline li { display: grid; grid-template-columns: 6.5rem 1fr; gap: .8rem; padding: .35rem 0 .35rem .9rem; } .sv-timeline time { font-weight: 700; font-variant-numeric: tabular-nums; color: var(--sv-1); }
.sv-stepper { margin: 0; padding-left: 1.3rem; } .sv-stepper li { margin: .3rem 0; } .sv-stepper .todo { color: #7b8a94; } .sv-stepper .now { color: inherit; background: #fdecd2; border-radius: 4px; padding: .3rem .5rem; margin-left: -.5rem; } .sv-stepper .done { text-decoration: none; opacity: .75; }
.sv-q { margin: 0 0 .5rem; font-weight: 600; } .sv-opts { display: grid; gap: .4rem; } .sv-opt { text-align: left; font: inherit; padding: .45rem .7rem; border: 1px solid #81939c; border-radius: 5px; background: #fff; color: inherit; cursor: pointer; } .sv-opt:hover { background: #eaf0f2; } .sv-opt.right { background: #d9f0e0; border-color: #3c8d5a; } .sv-opt.wrong { background: #f8dcdc; border-color: #c2415b; }
.sv-feedback { margin: .5rem 0 0; font-size: .92em; } .sv-details summary { cursor: pointer; font-weight: 600; color: var(--sv-1); }
.sv-lab { display: flex; flex-wrap: wrap; gap: .6rem; margin-bottom: .6rem; } .sv-lab > div { flex: 1 1 8.5rem; min-width: 0; }
.sv-frame-img { position: relative; line-height: 0; } .sv-lab img { display: block; width: 100%; height: auto; border: 1px solid #81939c; border-radius: 4px; background: #222; margin: 0; cursor: default; }
.sv-lab span { display: block; margin-top: .25rem; font-size: .86em; font-weight: 600; text-align: center; }
.sv-crop { position: absolute; border: 2px solid var(--sv-2); box-shadow: 0 0 0 1px #fff; pointer-events: none; }
.sv-minihist { display: block; width: 100%; height: auto; margin-top: .25rem; }
.study-visual-unavailable { padding: .5rem .8rem; border: 1px dashed #81939c; color: #44545e; }
.study-visual :focus-visible { outline: 3px solid #e0a526; outline-offset: 2px; }
@media (prefers-reduced-motion: no-preference) { .sv-opt, .study-controls button { transition: background .15s; } }
@media print { .study-controls, .sv-opts button:not(.right) { } .study-controls { display: none; } .study-visual { break-inside: avoid; print-color-adjust: exact; -webkit-print-color-adjust: exact; } }
`;

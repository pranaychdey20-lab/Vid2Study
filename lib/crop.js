/**
 * A crop box that never cuts through what is drawn (pure). The vision model's box says WHERE the picture is, not exactly how far it
 * reaches: a diagram half inside it would be printed cut. The box is therefore grown until every shape or line of writing that
 * crosses its edge is inside it; when that makes it nearly the whole frame, there is nothing to crop and the frame stays whole.
 */

/** Pixels that differ from the frame's most common colour. `data` is RGBA, w x h. */
export function inkMask(data, w, h) {
  const count = new Map();
  for (let i = 0; i < w * h; i++) {
    const k = (data[i * 4] >> 4 << 8) | (data[i * 4 + 1] >> 4 << 4) | (data[i * 4 + 2] >> 4);
    count.set(k, (count.get(k) || 0) + 1);
  }
  const top = [...count].reduce((a, b) => (b[1] > a[1] ? b : a))[0];
  const bg = [((top >> 8) << 4) + 8, (((top >> 4) & 15) << 4) + 8, ((top & 15) << 4) + 8];
  const ink = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) ink[i] = Math.abs(data[i * 4] - bg[0]) + Math.abs(data[i * 4 + 1] - bg[1]) + Math.abs(data[i * 4 + 2] - bg[2]) > 60 ? 1 : 0;
  return ink;
}

/** Shapes: ink joined across small gaps (dashed lines, the letters of a formula). Each is the bounding box of its ink. */
function shapes(ink, w, h) {
  const rx = Math.max(1, Math.round(w * 0.011)), ry = Math.max(1, Math.round(w * 0.006));
  const grown = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!ink[y * w + x]) continue;
      for (let dy = -ry; dy <= ry; dy++) {
        const yy = y + dy;
        if (yy >= 0 && yy < h) grown.fill(1, yy * w + Math.max(0, x - rx), yy * w + Math.min(w - 1, x + rx) + 1);
      }
    }
  }
  const seen = new Uint8Array(w * h), out = [], stack = [];
  for (let start = 0; start < w * h; start++) {
    if (!grown[start] || seen[start]) continue;
    const s = { x0: w, y0: h, x1: -1, y1: -1, pixels: [] };
    seen[start] = 1; stack.push(start);
    while (stack.length) {
      const i = stack.pop(), x = i % w, y = (i - x) / w;
      if (ink[i]) { s.pixels.push(i); if (x < s.x0) s.x0 = x; if (x > s.x1) s.x1 = x; if (y < s.y0) s.y0 = y; if (y > s.y1) s.y1 = y; }
      for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
        const j = ny * w + nx;
        if (nx >= 0 && nx < w && ny >= 0 && ny < h && grown[j] && !seen[j]) { seen[j] = 1; stack.push(j); }
      }
    }
    if (s.x1 >= 0) out.push(s);
  }
  return out;
}

/**
 * @param {Uint8Array} ink  @param {number} w  @param {number} h
 * @param {{x:number,y:number,w:number,h:number}} box fractions of the frame
 * @returns {{x:number,y:number,w:number,h:number}|null} the box grown around everything it touches, or null: keep the whole frame
 */
export function safeCropBox(ink, w, h, box) {
  let x0 = Math.max(0, Math.floor(box.x * w)), y0 = Math.max(0, Math.floor(box.y * h));
  let x1 = Math.min(w - 1, Math.ceil((box.x + box.w) * w) - 1), y1 = Math.min(h - 1, Math.ceil((box.y + box.h) * h) - 1);
  const todo = shapes(ink, w, h);
  const pad = Math.max(1, Math.round(w * 0.008));
  for (let changed = true; changed;) {
    changed = false;
    for (let k = todo.length - 1; k >= 0; k--) {
      const s = todo[k];
      if (s.x1 < x0 || s.x0 > x1 || s.y1 < y0 || s.y0 > y1) continue;
      // specks (compression noise, a single dot) do not stretch the box
      if (s.pixels.length < 4 || !s.pixels.some(i => { const x = i % w, y = (i - x) / w; return x >= x0 && x <= x1 && y >= y0 && y <= y1; })) continue;
      todo.splice(k, 1);
      if (s.x0 >= x0 && s.x1 <= x1 && s.y0 >= y0 && s.y1 <= y1) continue;
      x0 = Math.max(0, Math.min(x0, s.x0 - pad)); y0 = Math.max(0, Math.min(y0, s.y0 - pad));
      x1 = Math.min(w - 1, Math.max(x1, s.x1 + pad)); y1 = Math.min(h - 1, Math.max(y1, s.y1 + pad));
      changed = true;
    }
  }
  const out = { x: x0 / w, y: y0 / h, w: (x1 - x0 + 1) / w, h: (y1 - y0 + 1) / h };
  return out.w * out.h > 0.8 ? null : out;
}

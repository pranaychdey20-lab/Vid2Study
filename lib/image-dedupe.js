/**
 * Which captured pictures are useless: BLANK ones (a flat rectangle, a broken-image icon) and DUPLICATES (the same picture caught twice,
 * even with different margins). `describeGray` and `samePicture` are pure; `signature` needs a browser canvas.
 * Deliberately strict: two pictures that differ in ONE digit must both be kept. Measured in a browser, a rescaled copy differs MORE than
 * that, so only the same pixels (margins aside) count as a repeat; anything else the student removes by hand.
 */
const SIZE = 256;

/** { blank, ratio, thumb } of a grey picture: the content box (without the plain margin) resampled to SIZE x SIZE. */
export function describeGray(gray, w, h) {
  const buckets = new Array(16).fill(0), sums = new Array(16).fill(0);
  for (let i = 0; i < w * h; i++) { const b = gray[i] >> 4; buckets[b]++; sums[b] += gray[i]; }
  const top = buckets.indexOf(Math.max(...buckets));
  const background = sums[top] / buckets[top];
  let ink = 0, x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (Math.abs(gray[y * w + x] - background) <= 32) continue;
    ink++;
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
  // nothing at all, or only a speck (a broken-image icon). A short equation on a big plain canvas is wide, so it stays.
  if (ink < 12 || (bw <= 48 && bh <= 48 && ink < w * h * 0.01)) return { blank: true, ratio: 1, thumb: null };
  const thumb = new Uint8Array(SIZE * SIZE);
  for (let ty = 0; ty < SIZE; ty++) {
    const sy = y0 + Math.floor(ty * bh / SIZE), ey = Math.max(sy + 1, y0 + Math.floor((ty + 1) * bh / SIZE));
    for (let tx = 0; tx < SIZE; tx++) {
      const sx = x0 + Math.floor(tx * bw / SIZE), ex = Math.max(sx + 1, x0 + Math.floor((tx + 1) * bw / SIZE));
      let sum = 0;
      for (let y = sy; y < ey; y++) for (let x = sx; x < ex; x++) sum += gray[y * w + x];
      thumb[ty * SIZE + tx] = Math.round(sum / ((ey - sy) * (ex - sx)));
    }
  }
  return { blank: false, ratio: bw / bh, thumb };
}

export function samePicture(a, b) {
  if (!a?.thumb || !b?.thumb || Math.abs(a.ratio - b.ratio) > 0.04 * Math.max(a.ratio, b.ratio)) return false;
  let sum = 0, far = 0;
  for (let i = 0; i < a.thumb.length; i++) {
    const d = Math.abs(a.thumb[i] - b.thumb[i]);
    sum += d;
    if (d > 64) far++;
  }
  return sum / a.thumb.length < 1.5 && far <= 4;
}

export async function signature(blob) {
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, 2400 / Math.max(bitmap.width, bitmap.height)); // native pixels: a margin must not change the content's scale
    const w = Math.max(1, Math.round(bitmap.width * scale)), h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff'; // transparent pictures sit on white, as on the page
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bitmap, 0, 0, w, h);
    const rgba = ctx.getImageData(0, 0, w, h).data;
    const gray = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) gray[i] = (rgba[i * 4] * 77 + rgba[i * 4 + 1] * 150 + rgba[i * 4 + 2] * 29) >> 8;
    return describeGray(gray, w, h);
  } finally { bitmap.close(); }
}

/**
 * Sort new captures into the ones worth keeping and the useless ones, comparing also with the pictures already held.
 * A picture that cannot be read is kept. @returns {Promise<{ keep: File[], skipped: { file: File, twin: File|null }[] }>}
 */
export async function filterCaptures(files, existing = [], read = signature) {
  const known = [], keep = [], skipped = [];
  for (const file of existing) { const s = await read(file).catch(() => null); if (s) known.push({ file, s }); }
  for (const file of files) {
    const s = await read(file).catch(() => null);
    const twin = s && !s.blank ? known.find(k => samePicture(k.s, s)) : null;
    if (s?.blank || twin) { skipped.push({ file, twin: twin?.file || null }); continue; }
    keep.push(file);
    if (s) known.push({ file, s });
  }
  return { keep, skipped };
}

/** "Captured image 7.png" -> 7 */
export const captureNumber = file => Number(/Captured image (\d+)/.exec(file?.name || '')?.[1]) || 0;

/** Replace the marker of picture `n` in the assignment text, with the "[Text read from image n: ...]" line that follows it. */
export function dropMarker(text, n, replacement = '') {
  if (!n) return text;
  const marker = new RegExp(String.raw`\[Captured image ${n}(?::[^\]\n]*)?\](?:\n\[Text read from image ${n}:[^\n]*\])?`, 'g');
  return String(text).replace(marker, () => replacement).replace(/\n{3,}/g, '\n\n');
}

/**
 * Pictures taken straight from the video for the checks (needs the DOM): the stills between the figures of a practical
 * demonstration, so its clip moves, and small JPEG copies of saved frames for a model to look at.
 */
import { blobGrabber } from './frames.js';

const asJpeg = (canvas, quality) => new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));

/** One still per time (seconds) from a video file, `width` pixels wide. A time that cannot be read is left out. */
export async function grabStills(source, times, signal, width = 640) {
  const grabber = blobGrabber(source, width);
  const out = [];
  try {
    const info = await grabber.open();
    const canvas = document.createElement('canvas');
    canvas.width = info.width; canvas.height = info.height;
    for (const t of times) {
      signal?.throwIfAborted();
      if (t >= info.duration - 0.1) break;
      try {
        await grabber.draw(t, canvas);
        const blob = await asJpeg(canvas, 0.72);
        if (blob) out.push({ t, blob });
      } catch (error) { if (error?.name === 'AbortError') throw error; }
    }
  } finally { grabber.close(); }
  return out;
}

/** A saved picture as base64 JPEG no wider than `width`. */
export async function jpegBase64(blob, width = 960) {
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  const k = Math.min(1, width / bitmap.width);
  canvas.width = Math.round(bitmap.width * k); canvas.height = Math.round(bitmap.height * k);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  const bytes = new Uint8Array(await (await asJpeg(canvas, 0.82)).arrayBuffer());
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/**
 * Audio helpers for speech-to-text (ES module): decoding to 16 kHz mono, silence and hallucination checks, the live-audio source
 * and its time map. The recognisers themselves are in lib/stt.js (cloud services and the local transcribers behind the bridge).
 * The old Whisper in the browser was removed: it was slower and less accurate than the local transcribers.
 */
import { fmtTime } from './common.js';

const SR = 16000;
const pct = (a, b) => (b ? Math.min(100, Math.round((a / b) * 100)) : null);

/**
 * The spoken-language setting as Whisper understands it: 'en', 'auto' (detect), or a language code.
 * 'hinglish' (Hindi and English mixed, as many Indian lectures are) is recognised as Hindi: Whisper then
 * writes the Hindi parts and keeps the English words, and the notes writer translates it all to English.
 */
export const asrLang = (language) => {
  const l = String(language || 'en').toLowerCase().trim();
  return l === 'hinglish' || l === 'hindi' ? 'hi' : l || 'en';
};

/** Decode a media Blob's audio to 16 kHz mono Float32Array. */
export async function decodeMono16k(blob) {
  let ab;
  try {
    const ctx = new AudioContext({ sampleRate: SR });
    ab = await ctx.decodeAudioData(await blob.arrayBuffer());
    ctx.close();
  } catch (e) {
    throw new Error(`Could not read the audio track (${e?.message || e}). The file may be too large to decode (about 1 GB or more), have no sound, or use an unsupported codec. Use captions instead.`);
  }
  if (ab.numberOfChannels === 1) return ab.getChannelData(0);
  const out = new Float32Array(ab.length);
  for (let c = 0; c < ab.numberOfChannels; c++) {
    const d = ab.getChannelData(c);
    for (let i = 0; i < out.length; i++) out[i] += d[i] / ab.numberOfChannels;
  }
  return out;
}

/** True when a stretch of audio is (nearly) silent: RMS below a small floor. */
export function isSilent(samples, floor = 0.004) {
  let sum = 0;
  const step = Math.max(1, Math.floor(samples.length / 20000));
  let n = 0;
  for (let i = 0; i < samples.length; i += step) { sum += samples[i] * samples[i]; n++; }
  return Math.sqrt(sum / Math.max(1, n)) < floor;
}

/** Whisper invents text on silence / music: drop bracketed tags and runs of the same line. */
export function cleanSegments(segs) {
  const out = [];
  let run = 0;
  for (const s of segs) {
    const t = s.text.trim();
    if (!t || /^[[(♪].*[\])♪]$/.test(t)) continue;
    const prev = out[out.length - 1];
    if (prev && prev.text.toLowerCase() === t.toLowerCase()) { if (++run >= 2) continue; } else run = 0;
    out.push({ ...s, text: t });
  }
  return out;
}

/**
 * Whisper fed music, or a language it was not told about (a Hindi song through the English model), does not
 * fail: it invents short stock phrases ("I'm sorry.", "Thank you.", "No! No! No!") again and again.
 * True when a transcript is mostly that: stock phrases, or very few distinct lines for its length.
 * Pure. @param {{text:string}[]} segs
 */
const STOCK = /^(i'?m (so )?sorry|i'?m not sure|thank you( so much)?( for watching)?|thanks( for watching)?|no+|yes|yeah|oh+|okay|ok|you|bye|hmm+|uh+|ah+|wow|what|please|come on|let'?s go|subscribe.*|music|applause|laughter)[.!?,\s]*$/i;
export function looksHallucinated(segs) {
  const lines = segs.map((s) => String(s.text || '').trim()).filter(Boolean);
  if (lines.length < 6) return false;
  const parts = lines.flatMap((l) => l.split(/(?<=[.!?])\s+/)).map((p) => p.trim()).filter(Boolean);
  const stock = parts.filter((p) => STOCK.test(p) || p.split(/\s+/).length <= 1).length / parts.length;
  const distinct = new Set(parts.map((p) => p.toLowerCase().replace(/[^a-z0-9ऀ-ॿ ]/g, ''))).size / parts.length;
  const words = lines.join(' ').split(/\s+/).length;
  return stock > 0.5 || (distinct < 0.3 && words / lines.length < 6);
}

/**
 * Map positions in recorded audio (seconds) to positions in the video, from the anchors the page sent:
 * each anchor says "these n samples starting at sample o were played from video time t0 to t1".
 * Handles playback speed, pauses for ads and stalls exactly, because every block carries its own times.
 * @param {{o:number,n:number,t0:number,t1:number}[]} anchors ordered by o
 * @returns {(sec:number)=>number}
 */
export function makeTimeMap(anchors, sr = SR) {
  // anchors may still be growing (live recording), so the empty check is made on every call
  return (sec) => {
    if (!anchors.length) return sec;
    const s = sec * sr;
    let lo = 0, hi = anchors.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (anchors[mid].o <= s) lo = mid; else hi = mid - 1; }
    const a = anchors[lo];
    const f = Math.min(1, Math.max(0, (s - a.o) / Math.max(1, a.n)));
    return a.t0 + f * (a.t1 - a.t0);
  };
}

/**
 * A sample source that is still being filled (YouTube audio heard from the tab). The recorder calls
 * push() with blocks as they arrive; transcribeAudio / transcribeCloud wait on until() for each
 * window, so transcription runs WHILE the video plays. Consumed audio is dropped (release()), so
 * memory stays small however long the video is.
 */
export function createLiveAudio() {
  let parts = []; // { o, a: Int16Array } in order
  const anchors = [];
  const pending = new Map();
  let length = 0, nextSeq = 0, finished = false, error = null, waiters = [];
  const wake = () => {
    waiters = waiters.filter((w) => {
      if (error) { w.rej(error); return false; }
      if (finished || length >= w.n) { w.res(); return false; }
      return true;
    });
  };
  const audio = {
    get length() { return length; },
    until: (n) => (error ? Promise.reject(error) : finished || length >= n ? Promise.resolve() : new Promise((res, rej) => waiters.push({ n, res, rej }))),
    slice(a, b) {
      const end = Math.min(b, length);
      const out = new Float32Array(Math.max(0, end - a));
      for (const p of parts) {
        const lo = Math.max(a, p.o), hi = Math.min(end, p.o + p.a.length);
        for (let i = lo; i < hi; i++) out[i - a] = p.a[i - p.o] / 32768;
      }
      return out;
    },
    release(upTo) { parts = parts.filter((p) => p.o + p.a.length > upTo); }
  };
  return {
    audio,
    mapTime: makeTimeMap(anchors),
    /** @param {{seq:number,n:number,t0:number,t1:number,b64:string}} m a block from the page (any order) */
    push(m) {
      pending.set(m.seq, m);
      while (pending.has(nextSeq)) {
        const q = pending.get(nextSeq);
        pending.delete(nextSeq++);
        const bin = atob(q.b64);
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        const a = new Int16Array(u8.buffer);
        parts.push({ o: length, a });
        anchors.push({ o: length, n: a.length, t0: q.t0, t1: q.t1 });
        length += a.length;
      }
      wake();
    },
    finish() { finished = true; wake(); },
    fail(e) { error = e; wake(); },
    get length() { return length; }
  };
}

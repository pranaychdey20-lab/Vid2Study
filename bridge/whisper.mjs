/**
 * The "Rishi transcriber": the same free local speech-to-text the Rishi voice assistant uses, whisper.cpp 1.8.3 with Whisper
 * Large v3 Turbo (q5_0), on the NVIDIA GPU when the CUDA build is there (Metal on a Mac with Homebrew's whisper-cpp). Optional: nothing
 * is downloaded until the student accepts the size and picks a folder in Options (`startInstall`, checksum-verified); an existing
 * install is used as it is. Where it looks, in order: VID2STUDY_WHISPER_DIR, the folder chosen at install (bridge/stt.json),
 * bridge/bin/whisper, an installed Rishi (%LOCALAPPDATA%\Rishi). A folder holds whisper-cli in `cuda/Release`, `Release` or itself
 * (or on the PATH) and the ggml-*.bin model. No audio leaves the computer.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, cpus } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installDir, rememberDir, freeBytes, fetchVerified, unpack, hasNvidia, rishiDirs, removeInstall, rishiOwner } from './sttfiles.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const EXE = process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli';
// best first: accuracy on accented English grows with the model; turbo is also the fastest of the large ones
const MODELS = [/large-v3-turbo/, /large-v3/, /large/, /medium/, /small/, /base/, /tiny/];
const onPath = () => { const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [EXE], { encoding: 'utf8', windowsHide: true }); return r.status === 0 ? r.stdout.split(/\r?\n/)[0].trim() : null; };

/** { gpu, cpu, model, dir } of the first usable install, or null. */
export function findWhisper() {
  const dirs = [process.env.VID2STUDY_WHISPER_DIR, installDir('rishi'), join(HERE, 'bin', 'whisper'),
    ...rishiDirs().map((r) => join(r, 'tools', 'whisper'))].filter(Boolean);
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    const at = (...p) => { const f = join(dir, ...p, EXE); return existsSync(f) ? f : null; };
    const gpu = at('cuda', 'Release');
    const cpu = at('Release') || at() || (process.platform === 'darwin' ? onPath() : null); // a Mac: Homebrew's whisper-cli (Metal)
    if (!gpu && !cpu) continue;
    const files = readdirSync(dir).filter((f) => /^ggml-.*\.bin$/i.test(f) && !/silero|vad/i.test(f));
    const model = MODELS.map((re) => files.find((f) => re.test(f))).find(Boolean) || files[0];
    if (model) return { gpu, cpu, model: join(dir, model), dir };
  }
  return null;
}

// ---------- optional install: the same files, from the same places, with the same checksums as Rishi's own setup ----------
const RELEASE = 'https://github.com/ggml-org/whisper.cpp/releases/download/v1.8.3';
const FILES = {
  cpu: { name: 'whisper-bin-x64.zip', url: `${RELEASE}/whisper-bin-x64.zip`, bytes: 3968674, sha256: 'd824b1e37599f882b396e73f1ee0bfd5d0529f700314c48311dcbd00b803321d' },
  cuda: { name: 'whisper-cublas-12.4.0-bin-x64.zip', url: `${RELEASE}/whisper-cublas-12.4.0-bin-x64.zip`, bytes: 459854042, sha256: 'c12a563333d3c3707be70754dc0e87c1cb58aa6333a87055bbcf9b524488dfb0' },
  model: { name: 'ggml-large-v3-turbo-q5_0.bin', url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin', bytes: 574041195, sha256: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2' }
};
let installing = null, installError = '', transcribing = false;

/** What an install would fetch here: bytes to download and to keep on disk (the GPU build unpacks to about 1.5x its zip). */
function plan() {
  if (process.platform === 'win32') {
    const gpu = hasNvidia();
    const download = FILES.cpu.bytes + FILES.model.bytes + (gpu ? FILES.cuda.bytes : 0);
    return { ok: true, gpu, download, disk: FILES.cpu.bytes * 3 + FILES.model.bytes + (gpu ? Math.round(FILES.cuda.bytes * 1.6) : 0) };
  }
  if (process.platform === 'darwin') return onPath() ? { ok: true, gpu: true, download: FILES.model.bytes, disk: FILES.model.bytes }
    : { ok: false, detail: 'On a Mac, first install whisper.cpp with Homebrew (brew install whisper-cpp); then Install fetches the speech model.' };
  return { ok: false, detail: 'Automatic install is for Windows and macOS. On Linux, build whisper.cpp and set VID2STUDY_WHISPER_DIR.' };
}

export const info = { id: 'rishi', name: 'Rishi transcriber', about: 'Whisper Large v3 Turbo through whisper.cpp. Any spoken language, including Hindi and Hinglish.', languages: 'all',
  speed: 'About 20x real time on an NVIDIA GPU (1-hour lecture in about 3 min); much slower without one', accuracy: '2.8% word errors', size: 'about 1.0 GB download, 1.3 GB on disk with an NVIDIA card (0.6 GB without)' };

export function status() {
  const w = findWhisper();
  return { ...info, ok: !!w, model: w ? w.model.replace(/^.*[\\/]ggml-|\.bin$/g, '') : '', device: w ? (w.gpu ? 'NVIDIA GPU' : process.platform === 'darwin' ? 'Apple GPU (Metal)' : 'processor') : '',
    dir: w?.dir || '', rishi: w ? rishiOwner(w.dir) : null, install: w ? null : plan(), installing, installError };
}

/** Start the install into `dir` in the background (once); progress is in status().installing. */
/** Delete the install found (only its own files). In the Rishi app's folder this removes it from Rishi too. */
export function remove() {
  if (transcribing) return { ok: false, detail: 'Wait for the Rishi transcriber to finish before deleting it.' };
  const w = findWhisper();
  if (!w) return { ok: false, detail: 'The Rishi transcriber is not installed.' };
  const own = ['Release', 'cuda', ...readdirSync(w.dir).filter((f) => /^ggml-.*\.bin$|^whisper-.*\.zip$/i.test(f))];
  try { removeInstall(w.dir, own); } catch (e) { return { ok: false, detail: `Could not delete everything in ${w.dir} (is the Rishi app using it?): ${e.message}` }; }
  rememberDir('rishi', null);
  return { ok: true, detail: `Deleted from ${w.dir}.` };
}

export function startInstall(picked) {
  if (findWhisper()) return { ok: true, detail: 'Already installed.' };
  const dir = join(picked, 'Vid2Study Whisper'); // its own folder, so Delete never touches anything else
  if (installing) return { ok: true, detail: 'Already installing.' };
  const p = plan();
  if (!p.ok) return { ok: false, detail: p.detail };
  const free = freeBytes(dir);
  if (free != null && free < p.disk * 1.1) return { ok: false, detail: `Not enough free space in ${dir}: it needs about ${(p.disk / 1e9).toFixed(1)} GB.` };
  installing = { step: 'Starting', percent: null };
  installError = '';
  const report = (step, percent) => { installing = { step, percent }; };
  (async () => {
    if (process.platform === 'win32') {
      unpack(await fetchVerified(FILES.cpu, dir, 'whisper.cpp', report), dir);
      if (p.gpu) unpack(await fetchVerified(FILES.cuda, dir, 'the NVIDIA GPU build', report), join(dir, 'cuda'));
    }
    await fetchVerified(FILES.model, dir, 'the speech model', report);
    rememberDir('rishi', dir);
  })().catch((e) => { installError = e.message; console.log(`Rishi transcriber install failed: ${e.message}`); }).finally(() => { installing = null; });
  return { ok: true, detail: 'Installing.' };
}

/** whisper-cli's -oj file -> [{ start, end, text }] in seconds. */
export function readSegments(json) {
  return (JSON.parse(json).transcription || [])
    .map((s) => ({ start: (s.offsets?.from || 0) / 1000, end: (s.offsets?.to || 0) / 1000, text: String(s.text || '').trim() }))
    .filter((s) => s.text);
}

function run(exe, args, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { cwd: dirname(exe), windowsHide: true, signal, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '', failure;
    let device;
    child.stderr.on('data', d => {
      err = (err + d).slice(-2000);
      if (/using CUDA\d* backend/i.test(err)) device = 'GPU (CUDA)';
      if (/using Metal backend/i.test(err)) device = 'Apple GPU (Metal)';
    });
    child.on('error', error => { failure = error; });
    child.on('close', (code) => {
      if (failure || signal?.aborted) return reject(signal?.aborted ? signal.reason : failure);
      if (code === 0) return resolve(device || 'CPU');
      reject(new Error(`whisper-cli stopped (code ${code}): ${err.trim().split('\n').slice(-3).join(' ')}`));
    });
  });
}

let chain = Promise.resolve(); // one transcription at a time: the model fills most of a laptop GPU's memory

/** @param {Buffer} wav 16 kHz mono PCM  @returns {Promise<{segments:object[], model:string, device:string}>} */
export function transcribe(wav, { language = 'en', signal } = {}) {
  const job = chain.then(async () => {
    signal?.throwIfAborted();
    const w = findWhisper();
    if (!w) throw Object.assign(new Error('The Rishi transcriber is not installed. Install it in Options > Speech-to-text.'), { status: 503 });
    const lang = /^[a-z]{2,3}$|^auto$/.test(language) ? language : 'en';
    const tmp = mkdtempSync(join(tmpdir(), 'v2s-whisper-'));
    transcribing = true;
    try {
      const file = join(tmp, 'audio.wav'), out = join(tmp, 'out');
      writeFileSync(file, wav);
      // greedy decoding (beam search was ~15% slower for the same words on lecture audio), timestamps (-oj); -mc 0 stops repeat loops
      const args = ['-m', w.model, '-f', file, '-l', lang, '-oj', '-of', out, '-mc', '0',
        '-t', String(Math.max(2, Math.min(8, Math.floor(cpus().length / 2))))];
      const gpu = !!w.gpu || process.platform === 'darwin';
      let device;
      try { device = await run(w.gpu || w.cpu, gpu ? args : [...args, '-ng'], signal); }
      catch (e) {
        if (signal?.aborted || !gpu) throw e;
        console.log(`Whisper on the GPU failed (${e.message}); using the CPU build.`);
        rmSync(`${out}.json`, { force: true });
        device = await run(w.cpu || w.gpu, [...args, '-ng'], signal);
      }
      return { segments: readSegments(readFileSync(`${out}.json`, 'utf8')), model: w.model.replace(/^.*[\\/]ggml-|\.bin$/g, ''), device };
    } finally {
      transcribing = false;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
  chain = job.catch(() => {});
  return job;
}

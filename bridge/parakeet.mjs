/**
 * Parakeet TDT 0.6B v2 (NVIDIA, English only): the fastest local transcriber. Tested on a 4.4-minute Indian-accented lecture clip:
 * 1.7% word errors, 62x real time on an RTX 5060 and 5x on Intel UHD graphics through DirectML (any Windows graphics card), against
 * 2.3% and ~15x for the Rishi transcriber. Runs in a small Python worker (parakeet_worker.py) that keeps the model on the GPU and stops
 * after 5 idle minutes. Install (into the folder the student picks): uv (a standalone Python installer) sets up Python + ONNX Runtime
 * (DirectML on Windows, Core ML on a Mac) in <dir>/env, and the model (ONNX, Hugging Face istupakov/parakeet-tdt-0.6b-v2-onnx) goes to
 * <dir>/model, every file checked against its published SHA-256.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { installDir, rememberDir, freeBytes, fetchVerified, unpack, rishiDirs, removeInstall, rishiOwner } from './sttfiles.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HF = 'https://huggingface.co/istupakov/parakeet-tdt-0.6b-v2-onnx/resolve/main';
const MODEL = [
  ['config.json', 97], ['vocab.txt', 9384],
  ['nemo128.onnx', 139764, 'a9fde1486ebfcc08f328d75ad4610c67835fea58c73ba57e3209a6f6cf019e9f'],
  ['decoder_joint-model.onnx', 35792059, 'cbb52a07bd70ab5b67f8439d4b3cd8704b18467b4430bcacb5adabe154b8d191'],
  ['encoder-model.onnx', 41770866, '3987bcd28175d829d12888a996a84e8f62a0e374d9ffd640662c1515adc679d3'],
  ['encoder-model.onnx.data', 2435420160, '4dab7362d4874d85965045b1e41b2d61dd2cc0fb25671a7f6b3dc47bf120cc41']
].map(([name, bytes, sha256]) => ({ name, bytes, sha256, url: `${HF}/${name}` }));
const MODEL_BYTES = MODEL.reduce((n, f) => n + f.bytes, 0);
const RUNTIME_BYTES = 300e6; // Python + ONNX Runtime + onnx-asr + numpy, measured 233 MB installed on Windows
const UV = { win32: 'uv-x86_64-pc-windows-msvc.zip', darwin: process.arch === 'arm64' ? 'uv-aarch64-apple-darwin.tar.gz' : 'uv-x86_64-apple-darwin.tar.gz' }[process.platform];
const PACKAGES = process.platform === 'win32' ? ['onnxruntime-directml==1.24.4', 'onnx-asr==0.12.0', 'numpy'] : ['onnxruntime', 'onnx-asr==0.12.0', 'numpy'];

export const info = { id: 'parakeet', name: 'Parakeet (English only, fastest)', about: 'NVIDIA Parakeet TDT 0.6B. English lectures only (other languages go to the next transcriber). On any Windows graphics card, or a Mac.', languages: 'en',
  speed: 'About 55-68x real time on an NVIDIA GPU (1-hour lecture in about 1 min); about 5x on basic laptop graphics', accuracy: '2.0% word errors', size: 'about 2.6 GB download, 2.8 GB on disk' };

const pythonIn = (dir) => join(dir, 'env', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
/** The first complete install: VID2STUDY_PARAKEET_DIR, the folder chosen in Options, then the Rishi app's tools\parakeet (any drive). */
function find() {
  const dirs = [process.env.VID2STUDY_PARAKEET_DIR, installDir('parakeet'), ...rishiDirs().map((r) => join(r, 'tools', 'parakeet'))].filter(Boolean);
  for (const dir of dirs) {
    if (!existsSync(pythonIn(dir))) continue;
    const model = join(dir, 'model');
    const whole = MODEL.every((f) => { try { return statSync(join(model, f.name)).size === f.bytes; } catch { return false; } });
    if (whole) return { dir, model, python: pythonIn(dir) };
  }
  return null;
}
const OWN_FILES = ['env', 'model', 'python', 'uv', 'uv-cache', 'worker.py']; // what an install puts in its folder

/** Delete the install found (only its own files). In the Rishi app's folder this removes it from Rishi too. */
export function remove() {
  const p = find();
  if (!p) return { ok: false, detail: 'Parakeet is not installed.' };
  worker?.child.kill(); worker = null;
  try { removeInstall(p.dir, OWN_FILES); } catch (e) { return { ok: false, detail: `Could not delete everything in ${p.dir}: ${e.message}` }; }
  if (installDir('parakeet')) rememberDir('parakeet', null);
  return { ok: true, detail: `Deleted from ${p.dir}.` };
}

let installing = null, installError = '', device = '';

export function status() {
  const p = find();
  const install = UV ? { ok: true, download: MODEL_BYTES + RUNTIME_BYTES * 0.4, disk: MODEL_BYTES + RUNTIME_BYTES } : { ok: false, detail: 'Automatic install is for Windows and macOS.' };
  return { ...info, ok: !!p, model: p ? 'tdt-0.6b-v2' : '', device: p ? device || (process.platform === 'darwin' ? 'Apple GPU (Core ML)' : 'GPU (DirectML)') : '', dir: p?.dir || '', rishi: p ? rishiOwner(p.dir) : null,
    install: p ? null : install, installing, installError };
}

function run(exe, args, env = {}) {
  const r = spawnSync(exe, args, { encoding: 'utf8', windowsHide: true, env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`${args.slice(0, 2).join(' ')} failed: ${(r.stderr || r.stdout || r.error?.message || '').trim().split('\n').slice(-2).join(' ')}`);
}

export function startInstall(picked) {
  if (find()) return { ok: true, detail: 'Already installed.' };
  const dir = join(picked, 'Vid2Study Parakeet'); // its own folder, so Delete never touches anything else
  if (installing) return { ok: true, detail: 'Already installing.' };
  if (!UV) return { ok: false, detail: 'Automatic install is for Windows and macOS.' };
  const free = freeBytes(dir);
  if (free != null && free < (MODEL_BYTES + RUNTIME_BYTES) * 1.1) return { ok: false, detail: `Not enough free space in ${dir}: it needs about ${((MODEL_BYTES + RUNTIME_BYTES) / 1e9).toFixed(1)} GB.` };
  installing = { step: 'Starting', percent: null };
  installError = '';
  const report = (step, percent) => { installing = { step, percent }; };
  (async () => {
    const tools = join(dir, 'uv');
    const uv = join(tools, process.platform === 'win32' ? 'uv.exe' : 'uv');
    if (!existsSync(uv)) unpack(await fetchVerified({ name: UV, url: `https://github.com/astral-sh/uv/releases/latest/download/${UV}` }, tools, 'the Python installer (uv)', report), tools);
    // uv puts the Python it downloads inside the chosen folder too
    const env = { UV_PYTHON_INSTALL_DIR: join(dir, 'python'), UV_CACHE_DIR: join(dir, 'uv-cache') };
    if (!existsSync(pythonIn(dir))) { report('Setting up Python', null); run(uv, ['venv', '--python', '3.12', join(dir, 'env')], env); }
    report('Installing ONNX Runtime', null);
    run(uv, ['pip', 'install', '--python', pythonIn(dir), ...PACKAGES], env);
    rmSync(join(dir, 'uv-cache'), { recursive: true, force: true });
    for (const f of MODEL) await fetchVerified(f, join(dir, 'model'), `the speech model (${f.name})`, report);
    rememberDir('parakeet', dir);
  })().catch((e) => { installError = e.message; console.log(`Parakeet install failed: ${e.message}`); }).finally(() => { installing = null; });
  return { ok: true, detail: 'Installing.' };
}

// ---------- the worker: started on first use, kept while lectures are being transcribed ----------
let worker = null, idle = null, chain = Promise.resolve();
function startWorker(p) {
  const child = spawn(p.python, [join(HERE, 'parakeet_worker.py'), p.model], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout });
  const waiting = [];
  let err = '';
  child.stderr.on('data', (d) => { err = (err + d).slice(-1500); });
  lines.on('line', (l) => waiting.shift()?.(l));
  const gone = () => { if (worker?.child === child) worker = null; for (const w of waiting.splice(0)) w(null); };
  child.on('exit', gone);
  child.on('error', gone);
  const next = () => new Promise((resolve) => waiting.push(resolve));
  const ready = next().then((l) => {
    if (!l?.startsWith('READY')) throw new Error(`Parakeet did not start: ${(l || err).trim().slice(-300)}`);
    device = { DmlExecutionProvider: 'GPU (DirectML)', CoreMLExecutionProvider: 'Apple GPU (Core ML)' }[l.split(' ')[1]] || 'processor';
  });
  worker = { child, ready, ask: async (wav) => { child.stdin.write(JSON.stringify({ wav }) + '\n'); return next(); } };
  return worker;
}

/** @param {Buffer} wav 16 kHz mono PCM */
export function transcribe(wav, { signal } = {}) {
  const job = chain.then(async () => {
    signal?.throwIfAborted();
    const p = find();
    if (!p) throw Object.assign(new Error('Parakeet is not installed. Install it in Options > Speech-to-text.'), { status: 503 });
    clearTimeout(idle);
    const w = worker || startWorker(p);
    await w.ready;
    const tmp = mkdtempSync(join(tmpdir(), 'v2s-parakeet-'));
    try {
      writeFileSync(join(tmp, 'audio.wav'), wav);
      const line = await w.ask(join(tmp, 'audio.wav'));
      if (!line) throw new Error('The Parakeet worker stopped.');
      const j = JSON.parse(line);
      if (j.error) throw new Error(j.error);
      return { segments: j.segments, model: 'tdt-0.6b-v2', device };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
      idle = setTimeout(() => { worker?.child.kill(); worker = null; }, 5 * 60000); // frees the GPU memory between lectures
    }
  });
  chain = job.catch(() => {});
  return job;
}

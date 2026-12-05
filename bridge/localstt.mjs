/**
 * The optional local transcribers, in the order the extension falls back to them after the cloud speech services fail.
 * Each engine module exports: info {id, name, about, languages: 'en' | 'all'}, status(), startInstall(dir), transcribe(wav, {language, signal}).
 */
import * as rishi from './whisper.mjs';
import * as parakeet from './parakeet.mjs';
import { pickFolder } from './sttfiles.mjs';

export const ENGINES = [parakeet, rishi]; // fastest first
const byId = (id) => ENGINES.find((e) => e.info.id === id);

export const engines = () => ENGINES.map((e) => e.status());

export function install(id, dir) {
  const e = byId(id);
  if (!e) return { ok: false, detail: 'Unknown transcriber.' };
  if (!dir) return { ok: false, detail: 'Choose a folder first.' };
  return e.startInstall(dir);
}

export function remove(id) {
  const e = byId(id);
  return e ? e.remove() : { ok: false, detail: 'Unknown transcriber.' };
}

let queue = Promise.resolve();
const shutdown = new AbortController();
function ordered(work) {
  const next = queue.then(work);
  queue = next.catch(() => {});
  return next;
}

export function transcribe(id, wav, opts = {}) {
  const e = byId(id);
  if (!e) throw Object.assign(new Error('Unknown transcriber.'), { status: 400 });
  const signal = opts.signal ? AbortSignal.any([opts.signal, shutdown.signal]) : shutdown.signal;
  return ordered(async () => {
    signal.throwIfAborted();
    if (e !== parakeet) await parakeet.release();
    return e.transcribe(wav, { ...opts, signal });
  });
}

export const release = session => ordered(() => parakeet.release(session));
export function stop() {
  shutdown.abort();
  return release();
}

export { pickFolder };

/**
 * Shared pieces of the optional local transcribers (whisper.mjs, parakeet.mjs): where each one is installed (bridge/stt.json,
 * machine-specific, git-ignored), checksum-verified downloads with progress, unpacking, free disk space and the folder picker.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONFIG = join(HERE, 'stt.json');

/** The folder an engine was installed into (or null). The older bridge/whisper.json {"dir"} still counts for the Rishi transcriber. */
export function installDir(engine) {
  const read = (file) => { try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return {}; } };
  return read(CONFIG)[engine] || (engine === 'rishi' ? read(join(HERE, 'whisper.json')).dir : null) || null;
}

export function rememberDir(engine, dir) {
  let all = {};
  try { all = JSON.parse(readFileSync(CONFIG, 'utf8')); } catch { /* first install */ }
  all[engine] = dir;
  writeFileSync(CONFIG, JSON.stringify(all, null, 2));
}

/** Free bytes on the drive that holds `dir` (or its nearest existing parent), or null when it cannot be read. */
export function freeBytes(dir) {
  let at = dir;
  while (at && !existsSync(at)) { const up = dirname(at); if (up === at) break; at = up; }
  try { const s = statfsSync(at); return s.bavail * s.bsize; } catch { return null; }
}

const sha256 = async (file) => { const h = createHash('sha256'); for await (const c of createReadStream(file)) h.update(c); return h.digest('hex'); };

/**
 * Download one file into `dir` (skipped when it is there with the right checksum); a file with a wrong checksum is never kept.
 * `report(step, percent)` gets the progress.
 */
export async function fetchVerified(f, dir, label, report) {
  mkdirSync(dir, { recursive: true });
  const target = join(dir, f.as || f.name), part = `${target}.part`;
  if (existsSync(target) && (!f.sha256 || await sha256(target) === f.sha256)) return target;
  report(`Downloading ${label}`, 0);
  try {
    const res = await fetch(f.url);
    if (!res.ok) throw new Error(`${label}: HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length')) || f.bytes || 0;
    let got = 0;
    const count = new Transform({ transform(chunk, _e, done) { got += chunk.length; if (total) report(`Downloading ${label}`, Math.floor((got / total) * 100)); done(null, chunk); } });
    await pipeline(Readable.fromWeb(res.body), count, createWriteStream(part));
    if (f.sha256 && await sha256(part) !== f.sha256) throw new Error(`${label}: the downloaded file did not match its checksum.`);
    renameSync(part, target);
    return target;
  } finally { rmSync(part, { force: true }); }
}

/** Unpack a .zip or .tar.* with the system's tar (Windows 10+ and macOS have it), then delete the archive. */
export function unpack(archive, into) {
  mkdirSync(into, { recursive: true });
  const tar = process.platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  const r = spawnSync(tar, ['-xf', archive, '-C', into], { windowsHide: true });
  if (r.status !== 0) throw new Error(`Could not unpack ${archive}.`);
  rmSync(archive, { force: true });
}

export const hasNvidia = () => spawnSync('nvidia-smi', ['-L'], { windowsHide: true }).status === 0;

/** Ask the user for a folder with the system's own dialog. Resolves to the path, or null when cancelled. */
export function pickFolder(prompt = 'Choose where to install the transcriber') {
  if (process.platform === 'win32') {
    const ps = `Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }; ` +
      `$d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = '${prompt.replace(/'/g, "''")}'; $d.ShowNewFolderButton = $true; ` +
      `if ($d.ShowDialog($f) -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], { encoding: 'utf8', windowsHide: false });
    return r.stdout.trim() || null;
  }
  if (process.platform === 'darwin') {
    const r = spawnSync('osascript', ['-e', `POSIX path of (choose folder with prompt "${prompt.replace(/"/g, '')}")`], { encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim().replace(/\/$/, '') : null;
  }
  return null;
}

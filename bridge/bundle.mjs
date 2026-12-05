/**
 * "Bundle" mode for the Claude CLI: instead of pushing the whole lecture evidence into the message, the bridge lays it out as FILES in a
 * private temp folder and the CLI (tools Read + Write only, that folder only) reads them and WRITES the notes to notes.md, which the
 * bridge reads back. Only the instructions travel as message text; a long reply cannot be cut by the message size.
 *
 *   data/transcript.md          the raw lecture transcript
 *   data/frame-ocr.md           text read off the frames by OCR (verbatim)
 *   data/frame-descriptions.md  the vision model's description of each frame (kind, presentation, text, equations, detail)
 *   data/slide-equations.md     equations transcribed from slides
 *   data/other-evidence.md      cheap-model notes, text-only screen lines, sources, web results (only when present)
 *   frames/image-1.jpg ...      the frame pictures, numbered like "Image 1" in the instructions; a frame id in its label is part
 *                               of the name (frames/image-1_F12.jpg), which is how a vision call tells the frames apart
 *   README.txt                  what is where
 * A zip would be the same thing in one file, but no model API accepts a zip: the CLI can open a folder, so that is what it gets.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** evidence heading -> file. Headings are the ones lib/align.js (writerEvidence) and lib/prompts.js (evidenceOf) write. */
const SECTIONS = [
  [/^LECTURE TRANSCRIPT$/, 'data/transcript.md'],
  [/^FRAME OCR AND SELECTED SLIDE TEXT$/, 'data/frame-ocr.md'],
  [/^VISION DESCRIPTIONS$/, 'data/frame-descriptions.md'],
  [/^EQUATIONS TRANSCRIBED FROM SLIDES$/, 'data/slide-equations.md']
];
const HEADING = /^(?:LECTURE TRANSCRIPT|CHEAP AI CHUNK NOTES|FRAME OCR AND SELECTED SLIDE TEXT|EQUATIONS TRANSCRIBED FROM SLIDES|VISION DESCRIPTIONS|TEXT-ONLY SCREEN EVIDENCE|SOURCES FOUND IN THIS VIDEO|WEB RESULTS[^\n]*)$/;

/** One evidence text -> { file: text }. Unknown sections go to data/other-evidence.md; text with no known heading keeps its own name. */
export function splitEvidence(text, fallbackName = 'data/evidence.md') {
  const out = {};
  const add = (file, chunk) => { if (chunk.trim()) out[file] = (out[file] ? out[file] + '\n\n' : '') + chunk.trim() + '\n'; };
  let file = null, buf = [];
  const head = [];
  for (const line of String(text || '').split('\n')) {
    if (HEADING.test(line.trim())) {
      if (file) add(file, buf.join('\n'));
      buf = [];
      const hit = SECTIONS.find(([re]) => re.test(line.trim()));
      file = hit ? hit[1] : 'data/other-evidence.md';
      if (!hit) buf.push(line.trim());
    } else if (file) buf.push(line);
    else head.push(line); // text before the first heading
  }
  if (file) add(file, buf.join('\n'));
  add(file ? 'data/other-evidence.md' : fallbackName, head.join('\n'));
  return out;
}

const PART = 60000; // characters: what the CLI's Read tool takes in one go

/** A long file as parts cut at line ends: [[name, text]]. */
export function inParts(rel, text, size = PART) {
  if (text.length <= size) return [[rel, text]];
  const parts = [];
  let cur = '';
  for (const line of text.split('\n')) {
    for (let at = 0; at === 0 || at < line.length; at += size) {
      const piece = line.slice(at, at + size);
      if (cur && cur.length + piece.length + 1 > size) { parts.push(cur); cur = ''; }
      cur += piece + '\n';
    }
  }
  if (cur.trim()) parts.push(cur);
  return parts.map((t, i) => [rel.replace(/(\.[a-z]+)?$/, `-part${String(i + 1).padStart(2, '0')}$1`), t]);
}

const safeName = name => String(name || 'file.txt').replace(/[^\w. -]/g, '').slice(0, 60) || 'file.txt';

/**
 * Write the bundle. @returns {{ dir: string, files: string[], notesPath: string, cleanup: () => void }}
 */
export function writeBundle({ attachments = [], images = [] }) {
  const dir = mkdtempSync(join(tmpdir(), 'lh-bundle-'));
  mkdirSync(join(dir, 'data'));
  const files = [];
  const put = (rel, data) => { writeFileSync(join(dir, rel), data); files.push(rel); };
  for (const a of attachments) {
    const parts = splitEvidence(a.text, 'data/' + safeName(a.name).replace(/\.(?:txt|md)$/, '') + '.md');
    for (const [rel, text] of Object.entries(parts)) for (const [name, piece] of inParts(rel, text)) put(name, piece);
  }
  if (images.length) mkdirSync(join(dir, 'frames'));
  images.forEach((im, i) => {
    const ext = /png/i.test(im.mime) ? 'png' : /webp/i.test(im.mime) ? 'webp' : 'jpg';
    const label = String(im.label || '');
    const asked = /^Assignment image (\d+)/.exec(label)?.[1];
    const id = /^F\d+/.exec(label)?.[0] || (asked ? `assignment-image-${asked}` : '');
    put(`frames/image-${i + 1}${id ? '_' + id : ''}.${ext}`, Buffer.from(im.b64, 'base64'));
  });
  put('README.txt', ['Lecture evidence for the notes.', '', ...files.map(f => '- ' + f), '', 'Write the finished notes to notes.md in this folder.'].join('\n'));
  return {
    dir, files, notesPath: join(dir, 'notes.md'),
    cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* temp folder, the OS cleans it */ } }
  };
}

/** The answer the CLI wrote: notes.md, then notes-02.md, notes-03.md... joined in number order. '' when it wrote none. */
export function readNotes(bundle) {
  try {
    const parts = readdirSync(bundle.dir).map(name => ({ name, m: /^notes(?:-(\d+))?\.md$/.exec(name) })).filter(x => x.m)
      .sort((a, b) => Number(a.m[1] || 1) - Number(b.m[1] || 1)).map(x => readFileSync(join(bundle.dir, x.name), 'utf8'));
    return parts.map((text, i) => (i < parts.length - 1 && !text.endsWith('\n') ? text + '\n' : text)).join('');
  } catch { return ''; }
}

/** The instruction lines added to the prompt in bundle mode. */
export function bundleInstructions({ files, imageCount }) {
  return `

FILES (bundle mode): the lecture evidence the instructions above call "attached" or "listed" is NOT in this message. It is in the current folder:
${files.filter(f => f !== 'README.txt').map(f => '- ' + f).join('\n')}
${files.some(f => f.startsWith('data/')) ? 'Read EVERY file in data/ completely with the Read tool before writing (files ending -part01, -part02... are one document, in order). ' : ''}${imageCount ? `Open EVERY one of the ${imageCount} pictures in frames/ with the Read tool and judge it from what you see (frames/image-1 is "Image 1" in the instructions above, and so on; a name ending in _F12 is the frame labelled F12, one ending in _assignment-image-3 is "Assignment image 3").` : ''}
Then write the COMPLETE answer, exactly as the instructions above ask for it in a reply (every marker, every required final line), to notes.md in the current folder with the Write tool (the file holds only that answer). A long answer must not be squeezed or shortened to fit one write: split it at line ends into several files, each at most about 30,000 characters and written with its own Write call: notes.md, then notes-02.md, notes-03.md and so on. They are joined in that order, so repeat nothing between them. A JSON answer is one file. Finally reply with the single word DONE. Do not put the answer in your reply.`;
}

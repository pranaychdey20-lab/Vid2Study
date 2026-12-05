/** Shared helpers (ES module). Used by background, offscreen, options and results pages. */

const LEVELS = ['low', 'medium', 'high'];
export const lectureLockName = (key) => `vid2study:lecture:${key}`;
export const PROCESSING_LOCK = 'vid2study:processing-files';

/** Start with the course, then identify the selected subtopics or videos. */
export function combinedNotesTitle(topics, course) {
  const names = [...new Set(topics.map(name => String(name || '').replace(/\s+/g, ' ').trim()).filter(Boolean))];
  if (!names.length) return course ? course + ' — Combined notes' : 'Combined lecture notes';
  const suffix = names.length > 2 ? ' +' + (names.length - 2) + ' more' : '';
  return [course, names.slice(0, 2).join(' / ') + suffix, 'Combined notes'].filter(Boolean).join(' — ');
}

/** Older combined notes already record their source chapters in the document. */
export function savedNotesTitle(result) {
  if (result.source !== 'combined') return result.title;
  const chapters = [...String(result.summary_markdown || '').matchAll(/^## Chapter:[ \t]*(.+)$/gm)].map(match => match[1].trim());
  if (result.title !== combinedNotesTitle([], result.course) && result.title !== combinedNotesTitle(chapters)) return result.title;
  return combinedNotesTitle(chapters, result.course);
}

/** Lecture metadata from the completed batches, in the order used in the notes. */
export function combinedLectures(result) {
  if (result.source !== 'combined') return [];
  if (result.sourceLectures?.length) return result.sourceLectures;
  if (result.sourceLectureTitles?.length) return result.sourceLectureTitles.map(title => ({ title }));

  // Older results kept the video names and time ranges in front of each batch transcript.
  const record = String(result.sourceRecord || '').replace(/\r\n/g, '\n');
  const titles = [...record.matchAll(/(?:^|\n)((?:[\d:]+[-–][\d:]+ [-—] [^\n]+\n)+)\nTRANSCRIPT\n/g)]
    .flatMap(([, batch]) => batch.trimEnd().split('\n').map(line => line.replace(/^[\d:]+[-–][\d:]+ [-—] /, '')));
  return result.sourceUrls?.length && titles.length !== result.sourceUrls.length ? [] : titles.map(title => ({ title }));
}

export function addCombinedLectureList(markdown, lectures) {
  if (typeof markdown !== 'string' || !lectures.length || /^## Lectures covered[ \t]*\r?$/m.test(markdown)) return markdown;
  const label = value => String(value || '').replace(/\s+/g, ' ').trim().replace(/\$/g, () => '\\$');
  const modules = new Map();
  for (const lecture of lectures) {
    const moduleName = label(lecture.module), subtopic = label(lecture.chapter);
    if (!modules.has(moduleName)) modules.set(moduleName, new Map());
    const subtopics = modules.get(moduleName);
    if (!subtopics.has(subtopic)) subtopics.set(subtopic, []);
    subtopics.get(subtopic).push(label(lecture.title));
  }
  const list = [];
  for (const [moduleName, subtopics] of modules) {
    if (moduleName) list.push(`- **${moduleName}**`);
    const indent = moduleName ? '  ' : '';
    for (const [subtopic, titles] of subtopics) {
      if (subtopic) list.push(`${indent}- **${subtopic}**: ${titles.join(' + ')}`);
      else list.push(...titles.map(title => `${indent}- ${title}`));
    }
  }
  const block = ['## Lectures covered', '', ...list].join('\n');
  const titleHeading = /^#[ \t]+[^\r\n]*/;
  return titleHeading.test(markdown) ? markdown.replace(titleHeading, heading => heading + '\n\n' + block) : block + '\n\n' + markdown;
}

/** Selectable Gemini models. `levels` are the allowed thinking levels; `level` is the default. */
export const MODELS = [
  { id: 'gemini-4-argon', name: 'Gemini 4 Argon', level: 'medium', levels: LEVELS },
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', level: 'medium', levels: LEVELS },
  { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', level: 'medium', levels: LEVELS },
  { id: 'gemini-3.7-flash', name: 'Gemini 3.7 Flash', level: 'medium', levels: LEVELS },
  { id: 'gemini-3.6-flash', name: 'Gemini 3.6 Flash', level: 'medium', levels: ['minimal', ...LEVELS] },
  { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash-Lite', level: 'minimal', levels: ['minimal', ...LEVELS] },
  { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', level: 'medium', levels: LEVELS },
  { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', level: 'medium', levels: LEVELS }
];

/** Files injected as the content script, in order (adapters first, then content.js). */
export const CONTENT_FILES = ['adapters/util.js', 'adapters/iitg.js', 'adapters/youtube.js', 'adapters/generic.js', 'adapters/dock.js', 'content.js'];

/** Strip query string / hash so the same lecture always maps to one cache key. */
export function cleanUrl(u) {
  try {
    const x = new URL(u);
    x.search = '';
    x.hash = '';
    return x.toString();
  } catch {
    return u;
  }
}

/** Seconds -> "mm:ss" (or "h:mm:ss"). `sep` lets filenames use "-" instead of ":". */
export function fmtTime(sec, sep = ':') {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}${sep}${p(m)}${sep}${p(s)}` : `${p(m)}${sep}${p(s)}`;
}

const CLOCK = '\\d{1,3}:\\d{2}(?::\\d{2})?';
/**
 * The notes without video times, for the printed / exported page (the times stay in the stored notes
 * for the AI and for "copy"). Removes: "(mm:ss)" after headings, the "mm:ss —" before topics, the
 * "Watch at mm:ss" link lines, and the times inside figure titles and captions. Pure.
 * @param {string} md
 */
export function stripTimestamps(md) {
  return String(md || '')
    .replace(new RegExp(`^[ \\t]*\\[Watch at ${CLOCK}\\]\\([^)]*\\)[ \\t]*\\n?`, 'gim'), '')
    .replace(new RegExp(`^(#{2,4}[^\\n]*?)[ \\t]*\\(${CLOCK}\\)[ \\t]*$`, 'gm'), '$1')
    .replace(new RegExp(`^([ \\t]*[-*+][ \\t]+)\\**${CLOCK}\\**[ \\t]*[—–-][ \\t]*`, 'gm'), '$1')
    .replace(new RegExp(`\\*FIG (\\d+) · ${CLOCK} — `, 'g'), '*Fig $1 — ')
    .replace(new RegExp(`\\*\\*FIG (\\d+) · ${CLOCK}\\*\\* — `, 'g'), '**Fig $1** — ')
    .replace(new RegExp(`Narration at ${CLOCK}: `, 'g'), '')
    .replace(new RegExp(`On screen at ${CLOCK}\\.`, 'g'), 'On screen.')
    .replace(new RegExp(`\\b(Code|Table|Equations|Diagram|Chart|Schematic|Patent drawing|Map|Slide|Photo|Document|Scene) at ${CLOCK}\\b`, 'g'), '$1')
    .replace(new RegExp(`\\s*\\(\\[watch at ${CLOCK}\\]\\([^)]*\\)\\)`, 'gi'), '')
    .replace(/\n{3,}/g, '\n\n');
}

/** Make a string safe to use as a file or folder name. */
export function sanitizeName(s, fallback = 'untitled') {
  const out = String(s || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 120);
  return out || fallback;
}

/**
 * Plain-text version of the summary for pasting into another AI.
 * Frame markers become "[Figure N: title @ mm:ss — description]".
 */
export function toCopyText(result) {
  const byIndex = new Map(result.frames.map((f) => [f.index, f]));
  const used = new Set();
  let text = (result.summary_raw || '').replace(/\[\[FRAME:(\d+)\]\]/g, (_, n) => {
    const f = byIndex.get(Number(n));
    if (!f) return '';
    used.add(f.index);
    return `[Figure ${f.figure}: ${f.title} @ ${fmtTime(f.timestamp_seconds)} — ${f.description}]`;
  });
  text = text.replace(/\[\[VISUAL:\d+\]\]/g, ''); // notes saved before visuals were removed
  const rest = result.frames.filter((f) => !used.has(f.index));
  if (rest.length) {
    text += '\n\n## Figures\n' + rest
      .map((f) => `- [Figure ${f.figure}: ${f.title} @ ${fmtTime(f.timestamp_seconds)} — ${f.description}]`)
      .join('\n');
  }
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

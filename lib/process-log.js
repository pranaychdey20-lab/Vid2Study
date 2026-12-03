/**
 * The processing log of a lecture: a separate note (result.processLog, plain lines) saying what happened to the frames: which slides
 * reached the notes as text read by OCR (no picture), which were merged as repeats, which were dropped and why. It is not part of the
 * notes: the results page shows it in its own window, and the student can delete it. Pure.
 */
const MAX_LINES = 4000;

/** Add lines (deduplicated, in order) to result.processLog. Returns a new result. */
export function addLogEntries(result, lines) {
  const add = (lines || []).map(l => String(l || '').trim()).filter(Boolean);
  if (!add.length) return result;
  const have = String(result.processLog || '').split('\n').filter(Boolean);
  const seen = new Set(have);
  for (const l of add) if (!seen.has(l)) { have.push(l); seen.add(l); }
  return { ...result, processLog: have.slice(-MAX_LINES).join('\n') };
}

/** The log as Markdown for its window: lines starting with "## " are headings, the rest bullets. */
export function logMarkdown(log) {
  return String(log || '').split('\n').filter(Boolean).map(l => (l.startsWith('## ') ? `\n${l}\n` : `- ${l}`)).join('\n').trim();
}

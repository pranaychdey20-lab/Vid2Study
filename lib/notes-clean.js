/**
 * Mechanical clean-up of note Markdown (pure). Used when the notes are written and again when they are drawn, so notes saved by an
 * older version read correctly too. Nothing here calls an AI and nothing removes lecture content.
 */

const ITEM = /^(\d+)([.)])(\s+.*)$/;

/**
 * Numbered steps count 1, 2, 3. A writer that restarts at "1." after every displayed equation (or a renderer that sees each step
 * as a new list) is corrected: a step list stays open across equations, symbol notes, tables, figures, callouts and indented lines,
 * and closes at a heading, a label line or an ordinary paragraph. Only items at the left margin are renumbered.
 */
export function renumberSteps(markdown) {
  let count = 0, fence = '', display = false;
  return String(markdown || '').split('\n').map(line => {
    const trimmed = line.trim();
    const marker = /^(```|~~~)/.exec(trimmed)?.[1];
    if (marker && (!fence || marker === fence)) { fence = fence ? '' : marker; return line; }
    if (fence) return line;
    const dollars = (trimmed.match(/\$\$/g) || []).length;
    if (display) { if (dollars % 2) display = false; return line; }
    if (trimmed.startsWith('$$')) { display = dollars % 2 === 1; return line; }
    const item = ITEM.exec(line);
    if (item) {
      const written = Number(item[1]);
      // "1." again while a list is open is the next step; any other number is the writer's own count
      count = written === 1 || written === count ? count + 1 : written;
      return count + item[2] + item[3];
    }
    if (!trimmed || /^\s/.test(line) || /^(?:\[note\]|>|\||!\[|\*FIG |\[\[|<!--|\\\[|\\\])/i.test(trimmed)) return line;
    if (/^[-*+]\s/.test(trimmed)) { count = 0; return line; }
    count = 0;
    return line;
  }).join('\n');
}

/** The long "could not be confirmed letter for letter" paragraph older notes printed under a slide passage. */
const OCR_NOTICE = /^[ \t]*>[ \t]*\*The wording above could not be confirmed letter for letter:.*\*[ \t]*$\n?/gm;
export const stripOcrNotices = markdown => String(markdown || '').replace(OCR_NOTICE, '');

/** A "slide definition" of two or three words ("Multiple Linear Regression" Example:) defines nothing: it is dropped. */
export function dropEmptyDefinitions(markdown) {
  return String(markdown || '').replace(/^> \*\*Slide definition[^*\n]*:\*\*([^\n]*)\n(?!>)/gm, (all, passage) =>
    (passage.replace(/[^\p{L}\p{N}\s=]/gu, ' ').trim().split(/\s+/).length < 5 && !/[=$]/.test(passage) ? '' : all));
}

/** Everything above, in order. */
export const cleanNotes = markdown => dropEmptyDefinitions(renumberSteps(stripOcrNotices(markdown)));

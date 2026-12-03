/**
 * Token economy of the notes assistant: each request carries only what its question needs. A question about one idea gets that
 * section; the outline, the figure list, figure pictures, transcript / slide-text excerpts and the visual guide are added only when
 * the question asks for them. Pure (tested).
 */
/** Does the student want an illustration (a visual block) in the answer? */
export const wantsVisual = q => /\b(visual|illustrat\w*|diagram|graph|plot|chart|draw|sketch|interactive|slider|animat\w*|simulat\w*|3d|three[- ]dimensional|flow ?chart|histogram|visuali[sz]e|picture it|show me how|step[- ]by[- ]step picture)\b/i.test(String(q || ''));

/** Is the question about the figures (pictures, slides, frames) themselves? */
export const aboutFigures = q => /\b(fig(?:ure)?s?\.?\s*\d+|figures?|pictures?|images?|photos?|frames?|screenshots?|slides?|crop\w*|caption\w*|duplicat\w*|repeat\w*|same (?:picture|slide|image)|redundan\w*|what does (?:it|this|the) show)\b/i.test(String(q || ''));

/** Does it need the lecture's own words (transcript / slide text), beyond the notes? */
export const wantsSources = q => /\b(transcript|said|says|say|spoke|spoken|teacher|professor|lecturer|sir|ma'?am|in class|verbatim|exact(?:ly)? (?:words|wording)|ocr|slide text|on (?:the )?(?:slide|screen|board)|written|check|verify|correct|wrong|mistake|accurate|really|actually|source|evidence|missing|left out)\b/i.test(String(q || ''));

/** Does it ask about the processing log? */
export const wantsLog = q => /\b(processing log|log|ocr|dropped|merged|lost|missing (?:slides?|frames?|figures?))\b/i.test(String(q || ''));

/**
 * A whole-document request that names ONE text-only kind of change ("add the simple explanations to every topic", "rewrite all
 * sections as bullets") needs the sections only: no figure pictures, no lecture sources, no visual guide. Anything about figures,
 * diagrams or checking facts, a general "optimise" (unless it says only / just), or an unknown request keeps the full pass.
 */
export function textOnlyPass(q) {
  const t = String(q || '').toLowerCase();
  if (!/\b(in simple words|simple (?:words|english|explanations?)|simpl(?:er|ify|ified)|plain(?:er)? (?:words|english|language)|bullets?|bullet[- ]points?|shorten|shorter|concise|grammar|spelling|typos?|reword|translate|headings?)\b/.test(t)) return false;
  if (/\b(fig(?:ure)?s?\.?|pictures?|images?|photos?|frames?|screenshots?|slides?|crop\w*|captions?|duplicat\w*|repeat\w*|redundan\w*|diagrams?|visual\w*|charts?|graphs?|plots?|illustrat\w*|interactive|3d|check|verify|correctness|accura\w*|wrong|mistakes?|transcript|said|teacher|lecturer|professor|missing|sources?|worked examples?)\b/.test(t)) return false;
  return /\b(only|just)\b/.test(t) || !/\b(optimi[sz]e|refactor|overhaul|polish|clean\s*up|improve|fix|everything)\b/.test(t);
}

/** "undo", "undo the change\", "revert that", "redo": done by the app, no AI. Returns 'undo' | 'redo' | null. */
export function historyCommand(q) {
  const t = String(q || '').trim().toLowerCase().replace(/[.!?]+$/, '');
  if (/^(?:please\s+)?(?:undo|revert|reverse|take back|go back)(?:\s+(?:it|that|this|the(?:\s+last)?\s+(?:change|edit|changes|edits)|my last change|the last one|last change|last edit))?(?:\s+please)?$/.test(t)) return 'undo';
  if (/^(?:please\s+)?redo(?:\s+(?:it|that|the(?:\s+last)?\s+(?:change|edit)))?(?:\s+please)?$/.test(t)) return 'redo';
  return null;
}

/** The conversation so far, short: the last three exchanges, questions to 300 and answers to 500 characters. */
export const recentTurns = turns => (turns || []).slice(-3).map(t => `Student: ${String(t.q || '').slice(0, 300)}\nAssistant: ${String(t.a || '').slice(0, 500)}`).join('\n');

const TARGET = 60 * 60;
const LIMIT = 90 * 60;
export const durationSeconds = value => /^\d+(?::\d{2}){0,2}$/.test(String(value))
  ? String(value).split(':').reduce((total, part) => total * 60 + Number(part), 0) : 0;
const singleLine = text => String(text || '').replace(/\s+/g, ' ').trim();

/** Keep course order and subtopic boundaries. An unknown or oversized video gets its own batch. */
export function planCombined(lectures) {
  const groups = [];
  for (const lecture of lectures) {
    const chapter = singleLine(lecture.chapter);
    const chapterKey = chapter ? `${lecture.module || ''}\n${chapter}` : '';
    const duration = durationSeconds(lecture.duration);
    const last = groups.at(-1);
    const joins = last && last.chapterKey === chapterKey && duration && last.duration
      && last.duration < TARGET && last.duration + duration <= LIMIT;
    const group = joins ? last : { chapter, chapterKey, duration: 0, videos: [] };
    if (!joins) groups.push(group);
    group.videos.push({ url: lecture.url, title: singleLine(lecture.title) || 'Lecture', module: singleLine(lecture.module), duration });
    group.duration += duration;
  }
  const compact = [];
  for (const group of groups) {
    const previous = compact.at(-1);
    if (previous && previous.chapterKey === group.chapterKey && previous.duration && group.duration
      && previous.duration + group.duration <= LIMIT) {
      previous.duration += group.duration;
      previous.videos.push(...group.videos);
    } else compact.push(group);
  }
  return compact;
}

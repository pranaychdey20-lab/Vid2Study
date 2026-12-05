import { cleanUrl, combinedLectures } from './common.js';

const label = value => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();

export function readCombinedCoverage(result) {
  const sourceUrls = (result.sourceUrls || []).map(cleanUrl);
  let lectures = combinedLectures(result);
  if (!lectures.length && !sourceUrls.length) {
    const titles = new Set((result.frames || []).map(frame => frame.sourceVideo).filter(Boolean));
    for (const [, title] of String(result.sourceRecord || '').matchAll(/^\d+:\d{2}(?::\d{2})?[–-]\d+:\d{2}(?::\d{2})? [—-] ([^\r\n]+)$/gm)) {
      titles.add(title.trim());
    }
    lectures = [...titles].map(title => ({ title }));
  }
  // The stitched result stores video URLs and lecture names in the same order.
  const urlsByPosition = lectures.length === sourceUrls.length ? sourceUrls : [];
  return {
    course: label(result.course),
    courseId: result.courseId,
    urls: new Set(sourceUrls),
    lectures: lectures.map((lecture, i) => ({
      url: lecture.url ? cleanUrl(lecture.url) : urlsByPosition[i],
      title: label(lecture.title),
      module: label(lecture.module),
      chapter: label(lecture.chapter)
    }))
  };
}

/** Match exact URLs first, then use course and lecture metadata when a saved URL is absent or has changed. */
export function combinedCoverageFor(lectures, course, saved) {
  const covered = new Set();
  const rows = lectures.map(lecture => ({
    url: lecture.url, clean: cleanUrl(lecture.url), title: label(lecture.title),
    module: label(lecture.module), chapter: label(lecture.chapter)
  }));
  const currentUrls = new Set(rows.map(row => row.clean));
  const courseName = label(course.name);
  for (const entry of saved) {
    for (const row of rows) if (entry.urls.has(row.clean)) covered.add(row.url);
    const sameCourse = entry.courseId && course.id ? entry.courseId === course.id : courseName && entry.course === courseName;
    if (!sameCourse) continue;
    for (const lecture of entry.lectures) {
      if (!lecture.title || currentUrls.has(lecture.url)) continue;
      const matches = rows.filter(row => row.title === lecture.title
        && (!lecture.module || row.module === lecture.module)
        && (!lecture.chapter || row.chapter === lecture.chapter));
      if (matches.length === 1) covered.add(matches[0].url);
    }
  }
  return covered;
}

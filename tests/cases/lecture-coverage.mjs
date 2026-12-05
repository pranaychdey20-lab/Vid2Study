import assert from 'node:assert/strict';
import { readCombinedCoverage, combinedCoverageFor } from './lib/lecture-coverage.js';

const course = { id: 'robotics', name: 'Fundamentals of Robotics' };
const url = filename => `https://media-content-iitglms.b-cdn.net/${filename}.mp4`;
const current = [
  { url: url('rotations'), title: 'Lecture 06', module: 'Week 2', chapter: 'Rigid Body Transformation' },
  { url: url('transforms'), title: 'Lecture 07', module: 'Week 2', chapter: 'Rigid Body Transformation' },
  { url: url('origins'), title: 'Lecture 08', module: 'Week 2', chapter: 'Rigid Body Transformation' },
  { url: url('again'), title: 'Lecture 06', module: 'Week 3', chapter: 'DH Parameter Representation' },
  { url: url('other'), title: 'Lecture 09', module: 'Week 3', chapter: 'DH Parameter Representation' }
];
const result = (key, props) => readCombinedCoverage({ key, source: 'combined', course: course.name, ...props });
const withMetadata = result('combined:metadata', { sourceUrls: [url('old-rotations'), url('transforms') + '?signed=1'], sourceLectures: [
  { title: 'Lecture 06', module: 'Week 2', chapter: 'Rigid Body Transformation' },
  { title: 'Lecture 07', module: 'Week 2', chapter: 'Rigid Body Transformation' }
] });
const legacy = result('combined:legacy', { sourceRecord: '00:00–17:15 — Lecture 08\r\n\r\nTRANSCRIPT\r\n[00:00] Evidence' });
const ambiguous = result('combined:ambiguous', { frames: [{ sourceVideo: 'Lecture 06' }] });
const otherCourse = result('combined:other-course', { courseId: 'different-course', sourceLectures: [{ title: 'Lecture 09' }] });
const coverage = combinedCoverageFor(current, course, [withMetadata, legacy, ambiguous, otherCourse]);
assert.deepEqual(current.map(({ url }) => coverage.has(url)), [true, true, true, false, false]);
assert.equal(combinedCoverageFor(current, course, [legacy]).has(url('rotations')), false, 'deleting notes removes their coverage');

const exact = result('combined:exact', { sourceUrls: [url('again')], sourceLectures: [{ title: 'Lecture 07' }] });
assert.deepEqual([...combinedCoverageFor(current, course, [exact]).keys()], [url('again')], 'saved exact URL wins over a mismatched title');

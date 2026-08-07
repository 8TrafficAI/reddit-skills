import assert from 'node:assert/strict';
import test from 'node:test';

import { describeVisibility, planMedia, summarizeVoice } from './rdtx-contracts.mjs';

test('visibility contract distinguishes live, filtered, non-indexable, and removed', () => {
  const states = [
    describeVisibility({ removed_by_category: null, banned_at_utc: null, is_robot_indexable: true }),
    describeVisibility({ removed_by_category: 'automod_filtered', banned_at_utc: null, is_robot_indexable: false }),
    describeVisibility({ removed_by_category: null, banned_at_utc: null, is_robot_indexable: false }),
    describeVisibility({ removed_by_category: null, banned_at_utc: 1, is_robot_indexable: false }),
  ];
  assert.deepEqual(states.map((state) => state.state), [
    'live',
    'automod_filtered',
    'not_indexable',
    'removed',
  ]);
  assert.deepEqual(states.map((state) => state.public && state.indexable), [
    true,
    false,
    false,
    false,
  ]);
});

test('media planning handles image, gallery, video, external, and crosspost parent', () => {
  const image = planMedia({ url: 'https://i.redd.it/synthetic.png', post_hint: 'image' });
  const gallery = planMedia({
    is_gallery: true,
    gallery_data: { items: [{ media_id: 'one' }, { media_id: 'two' }] },
    media_metadata: {
      one: { m: 'image/jpeg', s: { u: 'https://preview.redd.it/one.jpg?x=1' } },
      two: { m: 'image/png', s: { u: 'https://preview.redd.it/two.png?x=1' } },
    },
  });
  const video = planMedia({
    crosspost_parent_list: [{
      is_video: true,
      permalink: '/r/synthetic/comments/video/fixture/',
      secure_media: { reddit_video: { duration: 12, has_audio: true } },
    }],
  });
  const external = planMedia({ url: 'https://example.invalid/resource' });

  assert.equal(image.jobs[0].type, 'image');
  assert.equal(gallery.jobs.length, 2);
  assert.equal(gallery.jobs[1].ext, 'png');
  assert.equal(video.jobs[0].type, 'video');
  assert.equal(video.jobs[0].has_audio, true);
  assert.equal(video.crossposted_from, '/r/synthetic/comments/video/fixture/');
  assert.equal(external.jobs[0].type, 'external');
});

test('voice aggregation keeps post and comment registers separate without mutating input', () => {
  const posts = [
    { title: 'I shipped a queue fix', body: 'A synthetic report with enough body text to enter the measured body register.', score: 3, flair: 'Report', is_self: true },
    { title: 'queue benchmark?', body: 'A second synthetic report with enough body text to measure separately.', score: 2, flair: 'Question', is_self: true },
    { title: 'raw queue demo', body: '', score: 1, flair: 'Demo', is_self: false },
  ];
  const comments = [
    { score: 1, body: 'short reply' },
    { score: 5, body: 'A longer reply with one reproducible check.' },
  ];
  const originalComments = structuredClone(comments);
  const first = summarizeVoice(posts, comments);
  const changed = summarizeVoice(posts, [
    { score: 1, body: 'tiny' },
    { score: 5, body: 'also tiny' },
  ]);

  assert.equal(first.body_shape.self_post_pct, 67);
  assert.equal(first.comment_shape.sampled, 2);
  assert.notEqual(first.body_shape.median_chars, first.comment_shape.median_chars);
  assert.equal(changed.title_shape.median_chars, first.title_shape.median_chars);
  assert.equal(changed.body_shape.median_chars, first.body_shape.median_chars);
  assert.notEqual(changed.comment_shape.median_chars, first.comment_shape.median_chars);
  assert.deepEqual(comments, originalComments);
  assert.deepEqual(first.samples.comments.map((comment) => comment.score), [5, 1]);
});

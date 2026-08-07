export function describeVisibility(post) {
  if (post.banned_at_utc) {
    return {
      state: 'removed',
      public: false,
      indexable: false,
      detail: 'removed by a moderator or the spam filter',
    };
  }
  if (post.removed_by_category === 'automod_filtered') {
    return {
      state: 'automod_filtered',
      public: false,
      indexable: post.is_robot_indexable === true,
      detail: 'held in the mod queue by AutoMod — reachable by direct link, but not indexable and not in public listings until a mod approves it',
    };
  }
  if (post.removed_by_category) {
    return {
      state: post.removed_by_category,
      public: false,
      indexable: false,
      detail: `removed: ${post.removed_by_category}`,
    };
  }
  if (post.is_robot_indexable === false) {
    return {
      state: 'not_indexable',
      public: true,
      indexable: false,
      detail: 'live but flagged non-indexable — no search or AI-answer visibility',
    };
  }
  return {
    state: 'live',
    public: true,
    indexable: true,
    detail: 'publicly visible and indexable',
  };
}

export function planMedia(post) {
  const jobs = [];
  const source = post.crosspost_parent_list?.length ? post.crosspost_parent_list[0] : post;
  if (source.is_gallery && source.gallery_data?.items) {
    source.gallery_data.items.forEach((item, index) => {
      const media = source.media_metadata?.[item.media_id];
      const url = media?.s?.u || media?.s?.gif;
      if (url) {
        jobs.push({
          type: 'gallery',
          idx: index + 1,
          url,
          caption: item.caption || null,
          ext: (media.m || 'image/jpeg').split('/')[1].replace('jpg', 'jpeg'),
        });
      }
    });
  } else if (source.is_video && source.secure_media?.reddit_video) {
    jobs.push({
      type: 'video',
      url: `https://www.reddit.com${source.permalink}`,
      duration: source.secure_media.reddit_video.duration,
      has_audio: source.secure_media.reddit_video.has_audio,
    });
  } else if (/i\.redd\.it/.test(source.url || '') || source.post_hint === 'image') {
    jobs.push({
      type: 'image',
      url: source.url,
      ext: (source.url.split('.').pop() || 'jpg').split('?')[0],
    });
  } else if (source.url && !/reddit\.com/.test(source.url)) {
    jobs.push({ type: 'external', url: source.url });
  }
  return {
    jobs,
    crossposted_from: post.crosspost_parent_list?.length ? source.permalink : null,
  };
}

export function summarizeVoice(posts, comments) {
  const titles = posts.map((post) => post.title);
  const bodies = posts
    .filter((post) => post.is_self && post.body.length > 40)
    .map((post) => post.body);
  const words = (text) => text.toLowerCase().match(/[a-z][a-z'-]{2,}/g) || [];
  const stop = new Set('the and for you your that this with have has are was but not from what all can will just like get about how why when who out one more some there their they them then than into out its it\'s i\'m i\'ve don\'t doesn\'t'.split(/\s+/));
  const frequency = {};
  const bigrams = {};

  for (const text of [...titles, ...bodies, ...comments.map((comment) => comment.body)]) {
    const tokens = words(text).filter((token) => !stop.has(token));
    tokens.forEach((token) => {
      frequency[token] = (frequency[token] || 0) + 1;
    });
    for (let index = 0; index < tokens.length - 1; index += 1) {
      const bigram = `${tokens[index]} ${tokens[index + 1]}`;
      bigrams[bigram] = (bigrams[bigram] || 0) + 1;
    }
  }

  const top = (values, count) => Object.entries(values)
    .sort((left, right) => right[1] - left[1])
    .slice(0, count)
    .map(([text, occurrences]) => ({ t: text, c: occurrences }));
  const percentage = (values, predicate) => Math.round(
    100 * values.filter(predicate).length / Math.max(1, values.length),
  );
  const median = (values) => {
    const sorted = [...values].sort((left, right) => left - right);
    return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  };

  return {
    title_shape: {
      median_chars: median(titles.map((title) => title.length)),
      pct_question: percentage(titles, (title) => title.trim().endsWith('?')),
      pct_first_person: percentage(titles, (title) => /\b(I|I'm|I've|my|we|our)\b/i.test(title)),
      pct_all_lowercase: percentage(titles, (title) => title === title.toLowerCase()),
      pct_has_number: percentage(titles, (title) => /\d/.test(title)),
      pct_colon_or_dash: percentage(titles, (title) => /[:—–-]/.test(title)),
    },
    body_shape: {
      self_post_pct: percentage(posts, (post) => post.is_self),
      median_chars: median(bodies.map((body) => body.length)),
      pct_code_block: percentage(bodies, (body) => /```|\n {4}\S/.test(body)),
      pct_headers: percentage(bodies, (body) => /^#{1,4}\s/m.test(body)),
      pct_bold: percentage(bodies, (body) => /\*\*/.test(body)),
      pct_bullets: percentage(bodies, (body) => /^[-*]\s/m.test(body)),
      pct_links: percentage(bodies, (body) => /https?:\/\//.test(body)),
    },
    comment_shape: {
      sampled: comments.length,
      median_chars: median(comments.map((comment) => comment.body.length)),
      pct_under_200: percentage(comments, (comment) => comment.body.length < 200),
    },
    distinctive_words: top(frequency, 25),
    recurring_phrases: top(bigrams, 18).filter((bigram) => bigram.c > 1),
    flairs_used: top(posts.reduce((counts, post) => {
      if (post.flair) counts[post.flair] = (counts[post.flair] || 0) + 1;
      return counts;
    }, {}), 8),
    samples: {
      titles: posts.slice(0, 14).map((post) => ({ score: post.score, title: post.title })),
      openings: bodies.slice(0, 8).map((body) => body.slice(0, 240).replace(/\s+/g, ' ')),
      comments: [...comments].sort((left, right) => right.score - left.score).slice(0, 10),
    },
  };
}

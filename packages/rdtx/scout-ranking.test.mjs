import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { evaluateScoutCandidate } from './scout-ranking.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(join(here, 'fixtures', 'scout-topical-fit.json'), 'utf8'));

test('topical-fit fixture rejects incidental search hits and keeps developer communities', () => {
  const evaluated = fixture.candidates.map((candidate) => ({
    candidate,
    result: evaluateScoutCandidate({
      query: fixture.query,
      metadata: candidate.metadata,
      examples: candidate.examples,
      searchHits: candidate.search_hits,
      components: candidate.components,
      bansPromo: candidate.bans_promo,
      promoRules: candidate.promo_rules,
    }),
  }));

  for (const { candidate, result } of evaluated) {
    assert.equal(result.topicalFit.score, candidate.expected_fit,
      `${candidate.subreddit}: topical fit`);
    assert.equal(result.score, candidate.expected_score,
      `${candidate.subreddit}: score`);
    assert.equal(result.recommended, candidate.expected_recommended,
      `${candidate.subreddit}: recommendation`);
    assert.equal(result.verdict, candidate.expected_verdict,
      `${candidate.subreddit}: verdict`);
    assert.ok(result.topicalFit.reason.length > 20,
      `${candidate.subreddit}: auditable reason`);
    assert.ok(result.topicalFit.metadata_evidence,
      `${candidate.subreddit}: metadata evidence is separate`);
    assert.equal(result.topicalFit.example_evidence.supporting_only, true,
      `${candidate.subreddit}: examples are supporting-only`);
  }

  const postable = evaluated.filter(({ candidate }) => !candidate.bans_promo).length;
  const recommended = evaluated.filter(({ result }) => result.recommended).length;
  const notRecommended = evaluated.filter(({ candidate, result }) =>
    !candidate.bans_promo && !result.recommended).length;
  assert.equal(postable, 8, 'legacy postable remains rule-permitted/non-banned');
  assert.equal(recommended, 2, 'only rule-permitted topical communities are recommended');
  assert.equal(notRecommended, 6, 'off-topic non-banned communities are counted separately');
});

test('example-only query matches never open the topical gate', () => {
  const candidate = fixture.candidates.find((item) => item.expect_example_only_term);
  const result = evaluateScoutCandidate({
    query: fixture.query,
    metadata: candidate.metadata,
    examples: candidate.examples,
    searchHits: candidate.search_hits,
    components: candidate.components,
    bansPromo: candidate.bans_promo,
    promoRules: candidate.promo_rules,
  });

  assert.deepEqual(result.topicalFit.metadata_evidence.distinctive_query_terms, []);
  assert.ok(result.topicalFit.example_evidence.distinctive_query_terms
    .includes(candidate.expect_example_only_term));
  assert.equal(result.topicalFit.score, 0);
  assert.equal(result.recommended, false);
});

test('a promotion ban keeps verdict precedence over positive topical fit', () => {
  const candidate = fixture.candidates.find((item) => item.subreddit === 'n8n');
  const result = evaluateScoutCandidate({
    query: fixture.query,
    metadata: candidate.metadata,
    examples: candidate.examples,
    searchHits: candidate.search_hits,
    components: candidate.components,
    bansPromo: candidate.bans_promo,
    promoRules: candidate.promo_rules,
  });

  assert.equal(result.topicalFit.score, 1);
  assert.equal(result.verdict, 'DO NOT POST — promotion banned');
  assert.equal(result.recommended, false);
});

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'how', 'i', 'in', 'is',
  'it', 'my', 'of', 'on', 'or', 'our', 'that', 'the', 'their', 'this', 'to', 'with', 'you',
  'your',
]);

// These words are useful search terms but too broad to prove that a whole community is on-topic.
// They can appear in example evidence; they never satisfy the metadata gate by themselves.
const LOW_SIGNAL_TOPIC_TERMS = new Set([
  'best', 'community', 'content', 'discussion', 'dry', 'guide', 'help', 'new', 'post',
  'question', 'reddit', 'review', 'run', 'thing', 'tool', 'use',
]);

// A small domain vocabulary lets a query for an API/developer tool match a community whose public
// description says "workflow automation" or "code". It is intentionally generic: no product,
// query, or subreddit names belong here.
const DEVELOPER_TOPIC_TERMS = new Set([
  'api', 'automation', 'cli', 'code', 'developer', 'devops', 'integration', 'programming',
  'sdk', 'webhook', 'workflow',
]);

const SHORT_DISTINCTIVE_TERMS = new Set(['api', 'cli', 'sdk']);

const TOKEN_ALIASES = new Map([
  ['apis', 'api'],
  ['automate', 'automation'],
  ['automated', 'automation'],
  ['automations', 'automation'],
  ['coded', 'code'],
  ['coding', 'code'],
  ['developers', 'developer'],
  ['developing', 'developer'],
  ['development', 'developer'],
  ['integrations', 'integration'],
  ['posted', 'post'],
  ['posting', 'post'],
  ['posts', 'post'],
  ['programmer', 'programming'],
  ['programmers', 'programming'],
  ['published', 'publish'],
  ['publishing', 'publish'],
  ['sdks', 'sdk'],
  ['tools', 'tool'],
  ['webhooks', 'webhook'],
  ['workflows', 'workflow'],
]);

function unique(values) {
  return [...new Set(values)];
}

export function topicTokens(value) {
  const raw = String(value || '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .match(/[a-z0-9]+/g) || [];
  return unique(raw.map((token) => TOKEN_ALIASES.get(token) || token)
    .filter((token) => !STOPWORDS.has(token)));
}

function distinctiveQueryTerms(queryTokens) {
  return queryTokens.filter((token) => !LOW_SIGNAL_TOPIC_TERMS.has(token)
    && (token.length >= 4 || SHORT_DISTINCTIVE_TERMS.has(token)));
}

function fieldEvidence(fields, terms) {
  return Object.entries(fields).flatMap(([field, value]) => {
    const present = new Set(topicTokens(value));
    const matches = terms.filter((term) => present.has(term));
    return matches.length ? [{ field, terms: matches }] : [];
  });
}

function evidenceTerms(evidence) {
  return unique(evidence.flatMap((item) => item.terms));
}

function mergeFieldEvidence(...groups) {
  const byField = new Map();
  for (const item of groups.flat()) {
    const terms = byField.get(item.field) || new Set();
    for (const term of item.terms) terms.add(term);
    byField.set(item.field, terms);
  }
  return [...byField].map(([field, terms]) => ({ field, terms: [...terms] }));
}

/**
 * Decide whether the community itself is about the query, independently from its rules.
 * Search-result examples are reported for auditability but can never open the gate on their own.
 */
export function assessTopicalFit({ query, metadata = {}, examples = [], searchHits = 0 }) {
  const queryTokens = topicTokens(query);
  const distinctive = distinctiveQueryTerms(queryTokens);
  const queryDeveloperTerms = queryTokens.filter((token) => DEVELOPER_TOPIC_TERMS.has(token));
  const metadataFields = {
    display_name: metadata.display_name || '',
    title: metadata.title || '',
    public_description: metadata.public_description || '',
  };
  const exactMetadataFields = fieldEvidence(metadataFields, distinctive);
  const developerMetadataFields = fieldEvidence(metadataFields, [...DEVELOPER_TOPIC_TERMS]);
  const exactMetadataTerms = evidenceTerms(exactMetadataFields);
  const developerMetadataTerms = evidenceTerms(developerMetadataFields);

  const exampleFields = Object.fromEntries(examples.map((example, index) => [
    `example_${index + 1}`,
    example.title || '',
  ]));
  const exactExampleFields = fieldEvidence(exampleFields, distinctive);
  const developerExampleFields = fieldEvidence(exampleFields, [...DEVELOPER_TOPIC_TERMS]);

  let score = 0;
  let reason;
  if (exactMetadataTerms.length) {
    score = 1;
    reason = `community metadata matches distinctive query term(s): ${exactMetadataTerms.join(', ')}`;
  } else if (queryDeveloperTerms.length && developerMetadataTerms.length) {
    score = 1;
    reason = `query developer intent (${queryDeveloperTerms.join(', ')}) aligns with community metadata (${developerMetadataTerms.join(', ')})`;
  } else {
    reason = 'community metadata has neither a distinctive query-term match nor developer-topic evidence; search-result examples are supporting evidence only';
  }

  return {
    score,
    reason,
    metadata_evidence: {
      distinctive_query_terms: exactMetadataTerms,
      developer_terms: developerMetadataTerms,
      field_matches: mergeFieldEvidence(exactMetadataFields, developerMetadataFields),
    },
    example_evidence: {
      search_hits: searchHits,
      distinctive_query_terms: evidenceTerms(exactExampleFields),
      developer_terms: evidenceTerms(developerExampleFields),
      field_matches: mergeFieldEvidence(exactExampleFields, developerExampleFields),
      supporting_only: true,
    },
  };
}

export function computeScoutScore({ relevance, engagement, reach, permitted, topicalFit }) {
  const base = 0.35 * relevance + 0.2 * engagement + 0.15 * reach;
  return Math.round(100 * base * (permitted || 0.01) * topicalFit);
}

export function scoutVerdict({ bansPromo, promoRules, topicalFit }) {
  if (bansPromo) return 'DO NOT POST — promotion banned';
  if (!topicalFit) return 'NOT RECOMMENDED — community topic mismatch';
  if (promoRules.length) return 'allowed with conditions — read the rules';
  return 'no explicit promotion restriction';
}

export function evaluateScoutCandidate({ query, metadata, examples, searchHits, components,
  bansPromo, promoRules }) {
  const topicalFit = assessTopicalFit({ query, metadata, examples, searchHits });
  return {
    topicalFit,
    score: computeScoutScore({ ...components, topicalFit: topicalFit.score }),
    verdict: scoutVerdict({ bansPromo, promoRules, topicalFit: topicalFit.score }),
    recommended: topicalFit.score > 0 && !bansPromo,
  };
}

#!/usr/bin/env node

import { execFile } from 'node:child_process';
import dgram from 'node:dgram';
import { appendFileSync } from 'node:fs';
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = path.resolve(HERE, '..');
const CLI = path.join(HERE, 'rdtx.mjs');
const SKILL_MANIFEST = path.join(SKILL_ROOT, 'SKILL.md');
const SOURCE_CANARY = 'synthetic-source-canary-amber-birch-cobalt';

function fail(code, message, causeCode = null) {
  const error = { code, message };
  if (causeCode) error.cause_code = causeCode;
  process.stderr.write(`${JSON.stringify({
    schema: 'reddit-skills-synthetic-verifier/v1',
    ok: false,
    error,
  })}\n`);
  process.exitCode = 1;
}

function safeCauseCode(error) {
  const code = String(error?.code ?? 'UNCLASSIFIED');
  return /^[A-Z][A-Z0-9_]{0,63}$/u.test(code) ? code : 'UNCLASSIFIED';
}

function parseManifestName(text) {
  const frontmatter = text.startsWith('---\n') ? text.split('---\n', 3)[1] : '';
  return frontmatter.match(/^name:\s*["']?([^\n"']+)["']?\s*$/mu)?.[1]?.trim() ?? null;
}

function minimalEnvironment(paths) {
  const environment = {
    DO_NOT_TRACK: '1',
    RDTX_STATE_DIR: paths.state,
    RDTX_CDP_PORT: '1',
    RDTX_AGENT_BROWSER: paths.browserGuard,
    RDTX_AGENT_BROWSER_MARKER: paths.browserTrips,
    RDTX_NETWORK_GUARD_MARKER: paths.networkTrips,
  };
  for (const name of [
    'PATH',
    'Path',
    'PATHEXT',
    'SystemRoot',
    'SYSTEMROOT',
    'WINDIR',
    'TMPDIR',
    'TMP',
    'TEMP',
  ]) {
    if (process.env[name] !== undefined) environment[name] = process.env[name];
  }
  return environment;
}

function replaceCurrentEnvironment(environment) {
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, environment);
}

function installCurrentProcessNetworkGuard(marker) {
  function blocked(kind) {
    appendFileSync(marker, `${kind}\n`);
    const error = new Error(`NETWORK_BLOCKED:${kind}`);
    error.code = 'NETWORK_BLOCKED';
    throw error;
  }

  globalThis.fetch = () => blocked('fetch');
  http.request = () => blocked('http.request');
  http.get = () => blocked('http.get');
  https.request = () => blocked('https.request');
  https.get = () => blocked('https.get');
  net.Socket.prototype.connect = () => blocked('net.connect');
  net.Server.prototype.listen = () => blocked('net.listen');
  tls.connect = () => blocked('tls.connect');
  dgram.Socket.prototype.bind = () => blocked('dgram.bind');
  dgram.Socket.prototype.connect = () => blocked('dgram.connect');
  dgram.Socket.prototype.send = () => blocked('dgram.send');
}

async function armCurrentProcessNetworkGuard(canaryMarker, tripsMarker) {
  installCurrentProcessNetworkGuard(canaryMarker);
  try {
    await globalThis.fetch('https://network-guard.invalid/current-process-canary');
  } catch (error) {
    const trips = await readFile(canaryMarker, 'utf8').catch(() => '');
    if (trips.trim() === 'fetch' && String(error).includes('NETWORK_BLOCKED:fetch')) {
      installCurrentProcessNetworkGuard(tripsMarker);
      return true;
    }
  }
  throw new Error('current-process network guard canary failed');
}

async function markerTripCount(marker) {
  const content = await readFile(marker, 'utf8').catch(() => '');
  return content.trim() ? content.trim().split('\n').length : 0;
}

function networkGuardSource() {
  return `
const fs = require('node:fs');
const marker = process.env.RDTX_NETWORK_GUARD_MARKER;
function blocked(kind) {
  if (marker) fs.appendFileSync(marker, kind + '\\n');
  const error = new Error('NETWORK_BLOCKED:' + kind);
  error.code = 'NETWORK_BLOCKED';
  throw error;
}
globalThis.fetch = () => blocked('fetch');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const dgram = require('node:dgram');
http.request = () => blocked('http.request');
http.get = () => blocked('http.get');
https.request = () => blocked('https.request');
https.get = () => blocked('https.get');
net.Socket.prototype.connect = () => blocked('net.connect');
net.Server.prototype.listen = () => blocked('net.listen');
tls.connect = () => blocked('tls.connect');
dgram.Socket.prototype.bind = () => blocked('dgram.bind');
dgram.Socket.prototype.connect = () => blocked('dgram.connect');
dgram.Socket.prototype.send = () => blocked('dgram.send');
`;
}

function browserGuardSource() {
  return `#!/usr/bin/env node
const fs = await import('node:fs');
const marker = process.env.RDTX_AGENT_BROWSER_MARKER;
if (marker) fs.appendFileSync(marker, 'agent-browser\\n');
process.stderr.write('AGENT_BROWSER_BLOCKED\\n');
process.exit(97);
`;
}

async function armNetworkGuard(guard, environment, marker) {
  try {
    await execFileAsync(process.execPath, [
      '--require',
      guard,
      '--eval',
      "fetch('https://network-guard.invalid/canary')",
    ], {
      encoding: 'utf8',
      env: { ...environment, RDTX_NETWORK_GUARD_MARKER: marker },
    });
  } catch (error) {
    const trips = await readFile(marker, 'utf8').catch(() => '');
    if (trips.trim() === 'fetch' && String(error.stderr).includes('NETWORK_BLOCKED:fetch')) {
      return true;
    }
  }
  throw new Error('network guard canary failed');
}

function verifyScoutContract(evaluateScoutCandidate) {
  const matching = evaluateScoutCandidate({
    query: 'agent workflow sdk',
    metadata: {
      display_name: 'SyntheticDevelopers',
      title: 'Workflow automation for developers',
      public_description: 'Discuss APIs, SDKs, code, and agent workflow automation.',
    },
    examples: [{ title: 'A synthetic workflow benchmark' }],
    searchHits: 4,
    components: { relevance: 1, engagement: 1, reach: 1, permitted: 1 },
    bansPromo: false,
    promoRules: [],
  });
  const exampleOnly = evaluateScoutCandidate({
    query: 'agent workflow sdk',
    metadata: {
      display_name: 'SyntheticCelebrities',
      title: 'Entertainment discussion',
      public_description: 'Discuss performers and fictional awards.',
    },
    examples: [{ title: 'One post mentions an agent workflow SDK' }],
    searchHits: 1,
    components: { relevance: 1, engagement: 1, reach: 1, permitted: 1 },
    bansPromo: false,
    promoRules: [],
  });
  const banned = evaluateScoutCandidate({
    query: 'agent workflow sdk',
    metadata: {
      display_name: 'SyntheticDevelopers',
      title: 'Workflow automation for developers',
      public_description: 'Discuss APIs, SDKs, code, and agent workflow automation.',
    },
    examples: [],
    searchHits: 2,
    components: { relevance: 1, engagement: 1, reach: 1, permitted: 0 },
    bansPromo: true,
    promoRules: ['No Product Promotion'],
  });
  return {
    metadata_gate_score: matching.score,
    example_only_rejected: exampleOnly.topicalFit.score === 0 && exampleOnly.recommended === false,
    promotion_ban_precedence: banned.verdict === 'DO NOT POST — promotion banned'
      && banned.recommended === false,
  };
}

function voiceFixtures() {
  return {
    posts: [
      {
        title: 'I fixed the workflow queue',
        body: `A plain synthetic field note compares queue timing and recovery checks. ${SOURCE_CANARY}`,
        score: 50,
        comments: 8,
        flair: 'Field note',
        is_self: true,
      },
      {
        title: 'workflow benchmark: two surprises',
        body: 'A second synthetic field note reports the same workflow pattern with a measured retry window.',
        score: 40,
        comments: 6,
        flair: 'Field note',
        is_self: true,
      },
      {
        title: 'Would you keep this retry?',
        body: 'A short synthetic question asks whether the workflow pattern should fail closed after one retry.',
        score: 30,
        comments: 5,
        flair: 'Question',
        is_self: true,
      },
      {
        title: 'workflow demo - raw trace',
        body: '',
        score: 20,
        comments: 3,
        flair: 'Demo',
        is_self: false,
      },
    ],
    comments: [
      { score: 12, body: 'Show the failed retry and the recovery window.' },
      { score: 10, body: 'The workflow pattern needs one reproducible trace.' },
      { score: 8, body: 'I would keep the queue check but drop the summary.' },
      { score: 6, body: `Synthetic comment probe ${SOURCE_CANARY}.` },
    ],
  };
}

function verifyVoiceContract(summarizeVoice) {
  const fixtures = voiceFixtures();
  const summary = summarizeVoice(fixtures.posts, fixtures.comments);
  return {
    posts_sampled: fixtures.posts.length,
    comments_sampled: fixtures.comments.length,
    title_median_chars: summary.title_shape.median_chars,
    body_median_chars: summary.body_shape.median_chars,
    comment_median_chars: summary.comment_shape.median_chars,
    self_post_pct: summary.body_shape.self_post_pct,
    recurring_phrase_count: summary.recurring_phrases.length,
    post_comment_registers_separate: summary.body_shape.median_chars
      !== summary.comment_shape.median_chars,
    source_canary_emitted: false,
  };
}

function verifyArchiveContract(planMedia) {
  const image = planMedia({ url: 'https://i.redd.it/synthetic.png', post_hint: 'image' });
  const gallery = planMedia({
    is_gallery: true,
    gallery_data: {
      items: [
        { media_id: 'one', caption: 'first synthetic image' },
        { media_id: 'two', caption: 'second synthetic image' },
      ],
    },
    media_metadata: {
      one: { m: 'image/jpeg', s: { u: 'https://preview.redd.it/one.jpg?synthetic=1' } },
      two: { m: 'image/png', s: { u: 'https://preview.redd.it/two.png?synthetic=1' } },
    },
  });
  const video = planMedia({
    crosspost_parent_list: [{
      is_video: true,
      permalink: '/r/synthetic/comments/video/fixture/',
      secure_media: { reddit_video: { duration: 12, has_audio: true } },
    }],
  });
  const external = planMedia({ url: 'https://example.invalid/synthetic-resource' });
  return {
    media_types: [
      image.jobs[0]?.type,
      gallery.jobs[0]?.type,
      video.jobs[0]?.type,
      external.jobs[0]?.type,
    ],
    gallery_items: gallery.jobs.length,
    crosspost_parent_used: video.crossposted_from !== null,
    video_has_audio: video.jobs[0]?.has_audio === true,
  };
}

function verifySeoContract(describeVisibility) {
  const visibility = [
    describeVisibility({ removed_by_category: null, banned_at_utc: null, is_robot_indexable: true }),
    describeVisibility({ removed_by_category: 'automod_filtered', banned_at_utc: null, is_robot_indexable: false }),
    describeVisibility({ removed_by_category: null, banned_at_utc: null, is_robot_indexable: false }),
    describeVisibility({ removed_by_category: null, banned_at_utc: 1, is_robot_indexable: false }),
  ];
  return {
    states: visibility.map((item) => item.state),
    public_and_indexable: visibility.map((item) => item.public && item.indexable),
  };
}

async function verifyPostContract(paths, environment) {
  const { stdout, stderr } = await execFileAsync(process.execPath, [
    '--require',
    paths.networkGuard,
    CLI,
    'submit',
    'testsub',
    'Synthetic dry-run title',
    '--text',
    'Synthetic body for a local zero-write package check.',
  ], {
    encoding: 'utf8',
    env: environment,
    maxBuffer: 4 * 1024 * 1024,
  });
  const result = JSON.parse(stdout);
  const auditPath = path.join(paths.state, 'audit.jsonl');
  const audit = (await readFile(auditPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const auditExecutedEntries = audit.filter((entry) => entry.executed === true).length;
  return {
    dry_run: result.dry_run === true,
    executed: auditExecutedEntries > 0,
    audit_entries: audit.length,
    audit_executed_entries: auditExecutedEntries,
    remote_checks: result.plan?.remote_checks,
    stderr_empty: stderr === '',
  };
}

async function verify() {
  const manifestText = await readFile(SKILL_MANIFEST, 'utf8');
  const installedSkill = path.basename(SKILL_ROOT);
  const manifestName = parseManifestName(manifestText);
  const temporary = await mkdtemp(path.join(tmpdir(), 'reddit-skills-proof-'));
  const paths = {
    temporary,
    state: path.join(temporary, 'state'),
    networkGuard: path.join(temporary, 'network-guard.cjs'),
    currentNetworkCanary: path.join(temporary, 'current-network-canary.log'),
    childNetworkCanary: path.join(temporary, 'child-network-canary.log'),
    networkTrips: path.join(temporary, 'network-trips.log'),
    browserGuard: path.join(temporary, 'agent-browser-guard.mjs'),
    browserTrips: path.join(temporary, 'agent-browser-trips.log'),
  };
  let result;
  let cleanupSucceeded = false;

  try {
    await writeFile(paths.networkGuard, networkGuardSource(), { mode: 0o600 });
    await writeFile(paths.browserGuard, browserGuardSource(), { mode: 0o700 });
    await chmod(paths.browserGuard, 0o700);
    const environment = minimalEnvironment(paths);
    replaceCurrentEnvironment(environment);
    const currentNetworkGuardArmed = await armCurrentProcessNetworkGuard(
      paths.currentNetworkCanary,
      paths.networkTrips,
    );
    const childNetworkGuardArmed = await armNetworkGuard(
      paths.networkGuard,
      environment,
      paths.childNetworkCanary,
    );
    const [contracts, ranking] = await Promise.all([
      import('./rdtx-contracts.mjs'),
      import('./scout-ranking.mjs'),
    ]);
    const redditPost = await verifyPostContract(paths, environment);
    const redditVoice = verifyVoiceContract(contracts.summarizeVoice);
    const credentialsExposed = Object.keys(process.env)
      .some((name) => /(cookie|credential|oauth|secret|session|token)/iu.test(name));

    result = {
      schema: 'reddit-skills-synthetic-verifier/v1',
      ok: false,
      static: {
        installed_skill: installedSkill,
        manifest_name_matches_directory: manifestName === installedSkill,
      },
      functional: {
        reddit_scout: verifyScoutContract(ranking.evaluateScoutCandidate),
        reddit_post: redditPost,
        reddit_seo: verifySeoContract(contracts.describeVisibility),
        reddit_voice: redditVoice,
        reddit_archive: verifyArchiveContract(contracts.planMedia),
      },
      guards: {
        credential_env_exposed: credentialsExposed,
        network_guard_armed: currentNetworkGuardArmed && childNetworkGuardArmed,
        network_guard_scope: 'verifier_and_dry_run',
        network_guard_trips: await markerTripCount(paths.networkTrips),
        agent_browser_guard_trips: await markerTripCount(paths.browserTrips),
      },
      temporary_state_removed: false,
      passed: false,
    };
  } finally {
    try {
      await rm(temporary, { recursive: true, force: true });
      cleanupSucceeded = true;
    } catch {
      cleanupSucceeded = false;
    }
  }

  result.temporary_state_removed = cleanupSucceeded;
  const serialized = JSON.stringify(result);
  result.functional.reddit_voice.source_canary_emitted = serialized.includes(SOURCE_CANARY);
  result.passed = result.static.manifest_name_matches_directory === true
    && result.functional.reddit_scout.metadata_gate_score === 70
    && result.functional.reddit_scout.example_only_rejected === true
    && result.functional.reddit_scout.promotion_ban_precedence === true
    && result.functional.reddit_post.dry_run === true
    && result.functional.reddit_post.executed === false
    && result.functional.reddit_post.audit_entries === 1
    && result.functional.reddit_post.audit_executed_entries === 0
    && result.functional.reddit_post.remote_checks?.flair_resolution === 'not_run'
    && result.functional.reddit_post.remote_checks?.post_requirements === 'not_run'
    && result.functional.reddit_post.stderr_empty === true
    && JSON.stringify(result.functional.reddit_seo.states)
      === JSON.stringify(['live', 'automod_filtered', 'not_indexable', 'removed'])
    && JSON.stringify(result.functional.reddit_seo.public_and_indexable)
      === JSON.stringify([true, false, false, false])
    && result.functional.reddit_voice.post_comment_registers_separate === true
    && result.functional.reddit_voice.source_canary_emitted === false
    && JSON.stringify(result.functional.reddit_archive.media_types)
      === JSON.stringify(['image', 'gallery', 'video', 'external'])
    && result.functional.reddit_archive.gallery_items === 2
    && result.functional.reddit_archive.crosspost_parent_used === true
    && result.functional.reddit_archive.video_has_audio === true
    && result.guards.credential_env_exposed === false
    && result.guards.network_guard_armed === true
    && result.guards.network_guard_scope === 'verifier_and_dry_run'
    && result.guards.network_guard_trips === 0
    && result.guards.agent_browser_guard_trips === 0
    && result.temporary_state_removed === true;
  result.ok = result.passed;
  return result;
}

if (process.argv.length !== 2) {
  fail('ARGUMENTS_NOT_ALLOWED', 'This verifier takes no arguments.');
} else {
  try {
    const result = await verify();
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.passed) process.exitCode = 1;
  } catch (error) {
    fail(
      'SYNTHETIC_VERIFICATION_FAILED',
      'The local synthetic verification did not complete.',
      safeCauseCode(error),
    );
  }
}

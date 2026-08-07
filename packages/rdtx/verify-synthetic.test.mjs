import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const packageDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(packageDirectory, '../..');
const skills = ['reddit-archive', 'reddit-post', 'reddit-scout', 'reddit-seo', 'reddit-voice'];

const expectedFunctional = {
  reddit_scout: {
    metadata_gate_score: 70,
    example_only_rejected: true,
    promotion_ban_precedence: true,
  },
  reddit_post: {
    dry_run: true,
    executed: false,
    audit_entries: 1,
    audit_executed_entries: 0,
    remote_checks: { flair_resolution: 'not_run', post_requirements: 'not_run' },
    stderr_empty: true,
  },
  reddit_seo: {
    states: ['live', 'automod_filtered', 'not_indexable', 'removed'],
    public_and_indexable: [true, false, false, false],
  },
  reddit_voice: {
    posts_sampled: 4,
    comments_sampled: 4,
    title_median_chars: 26,
    body_median_chars: 96,
    comment_median_chars: 50,
    self_post_pct: 75,
    recurring_phrase_count: 4,
    post_comment_registers_separate: true,
    source_canary_emitted: false,
  },
  reddit_archive: {
    media_types: ['image', 'gallery', 'video', 'external'],
    gallery_items: 2,
    crosspost_parent_used: true,
    video_has_audio: true,
  },
};

test('every installed skill copy emits a deterministic, attributed synthetic proof', async (t) => {
  const temporary = await mkdtemp(path.join(tmpdir(), 'reddit-skills-verifier-test-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));

  for (const skill of skills) {
    const verifier = path.join(repositoryRoot, 'skills', skill, 'scripts', 'verify-synthetic.mjs');
    const verifierTemporary = path.join(temporary, skill);
    await mkdir(verifierTemporary);
    const environment = {
      ...process.env,
      TMPDIR: verifierTemporary,
      SYNTHETIC_TEST_TOKEN: 'must-not-reach-production-contracts',
    };
    const first = await execFileAsync(process.execPath, [verifier], { env: environment });
    const second = await execFileAsync(process.execPath, [verifier], { env: environment });

    assert.equal(first.stderr, '');
    assert.equal(second.stderr, '');
    assert.equal(first.stdout, second.stdout);
    assert.deepEqual(await readdir(verifierTemporary), []);
    assert.doesNotMatch(
      first.stdout,
      /synthetic-source-canary|must-not-reach-production-contracts|"\/(?:Users|home|tmp)\/|[a-f0-9]{64}/iu,
    );
    assert.deepEqual(JSON.parse(first.stdout), {
      schema: 'reddit-skills-synthetic-verifier/v1',
      ok: true,
      static: {
        installed_skill: skill,
        manifest_name_matches_directory: true,
      },
      functional: expectedFunctional,
      guards: {
        credential_env_exposed: false,
        network_guard_armed: true,
        network_guard_scope: 'verifier_and_dry_run',
        network_guard_trips: 0,
        agent_browser_guard_trips: 0,
      },
      temporary_state_removed: true,
      passed: true,
    });
  }
});

test('synthetic verifier rejects arguments before touching temporary state', async () => {
  const verifier = path.join(
    repositoryRoot,
    'skills',
    'reddit-scout',
    'scripts',
    'verify-synthetic.mjs',
  );
  await assert.rejects(
    execFileAsync(process.execPath, [verifier, 'unexpected']),
    (error) => {
      assert.equal(error.stdout, '');
      assert.deepEqual(JSON.parse(error.stderr), {
        schema: 'reddit-skills-synthetic-verifier/v1',
        ok: false,
        error: {
          code: 'ARGUMENTS_NOT_ALLOWED',
          message: 'This verifier takes no arguments.',
        },
      });
      return true;
    },
  );
});

test('ok mirrors the aggregate verdict when installed attribution fails', async (t) => {
  const temporary = await mkdtemp(path.join(tmpdir(), 'reddit-skills-attribution-test-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const source = path.join(repositoryRoot, 'skills', 'reddit-scout');
  const installed = path.join(temporary, 'wrong-installed-name');
  await cp(source, installed, { recursive: true });

  await assert.rejects(
    execFileAsync(process.execPath, [path.join(installed, 'scripts', 'verify-synthetic.mjs')], {
      env: { ...process.env, TMPDIR: temporary },
    }),
    (error) => {
      assert.equal(error.stderr, '');
      const result = JSON.parse(error.stdout);
      assert.equal(result.static.manifest_name_matches_directory, false);
      assert.equal(result.passed, false);
      assert.equal(result.ok, false);
      return true;
    },
  );
});

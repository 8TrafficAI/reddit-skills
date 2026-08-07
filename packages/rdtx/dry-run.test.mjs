import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

test('submit without --yes stays local and records a dry-run audit', (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'rdtx-dry-run-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  const result = spawnSync(
    process.execPath,
    [
      new URL('./rdtx.mjs', import.meta.url).pathname,
      'submit',
      'testsub',
      'Synthetic dry-run title',
      '--text',
      'Synthetic body for a local zero-write package check.',
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        RDTX_STATE_DIR: stateDir,
        RDTX_CDP_PORT: '1',
        RDTX_AGENT_BROWSER: join(stateDir, 'must-not-run-agent-browser'),
      },
    },
  );

  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');

  const output = JSON.parse(result.stdout);
  assert.equal(output.ok, true);
  assert.equal(output.dry_run, true);
  assert.equal(output.plan.action, 'submit');
  assert.equal(output.plan.subreddit, 'testsub');
  assert.deepEqual(output.plan.remote_checks, {
    flair_resolution: 'not_run',
    post_requirements: 'not_run',
  });
  assert.match(output.note, /No Reddit request was made/);

  const audit = readFileSync(join(stateDir, 'audit.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(audit.length, 1);
  assert.equal(audit[0].executed, false);
  assert.equal(audit[0].reason, 'dry-run');
  assert.equal(audit[0].remote_checks.post_requirements, 'not_run');
});

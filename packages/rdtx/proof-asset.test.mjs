import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const packageDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(packageDirectory, '../..');
const svgPath = path.join(repositoryRoot, 'media', 'reddit-five-contract-proof.svg');
const pngPath = path.join(repositoryRoot, 'media', 'reddit-five-contract-proof.png');
const readmePath = path.join(repositoryRoot, 'README.md');
const verifierPath = path.join(
  repositoryRoot,
  'skills',
  'reddit-scout',
  'scripts',
  'verify-synthetic.mjs',
);

function attribute(attributes, name) {
  return attributes.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`, 'u'))?.[1] ?? null;
}

function svgTextElements(svg) {
  return [...svg.matchAll(/<text\b([^>]*)>([^<]*)<\/text>/gu)].map((match) => ({
    x: attribute(match[1], 'x'),
    y: attribute(match[1], 'y'),
    text: match[2],
  }));
}

function textAt(elements, x, y) {
  return elements.find((element) => element.x === String(x) && element.y === String(y))?.text;
}

test('five-contract social proof is source-backed, safe, and exactly 1200x630', async () => {
  const [png, svg, readme, verifier] = await Promise.all([
    readFile(pngPath),
    readFile(svgPath, 'utf8'),
    readFile(readmePath, 'utf8'),
    execFileAsync(process.execPath, [verifierPath], { encoding: 'utf8' }),
  ]);
  const proof = JSON.parse(verifier.stdout);

  assert.deepEqual(
    [...png.subarray(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  );
  assert.equal(png.toString('ascii', 12, 16), 'IHDR');
  assert.equal(png.readUInt32BE(16), 1200);
  assert.equal(png.readUInt32BE(20), 630);

  assert.doesNotMatch(
    svg,
    /<!DOCTYPE|<!ENTITY|<script\b|<foreignObject\b|\son[a-z]+\s*=|(?:href|xlink:href)\s*=\s*["'](?:https?:|data:|javascript:)/iu,
  );
  const parsed = await execFileAsync('python3', [
    '-c',
    'import sys, xml.etree.ElementTree as ET; root = ET.parse(sys.argv[1]).getroot(); assert root.tag == "{http://www.w3.org/2000/svg}svg"',
    svgPath,
  ], { encoding: 'utf8' });
  assert.equal(parsed.stdout, '');
  assert.equal(parsed.stderr, '');

  const root = svg.match(/^<svg\b([^>]*)>/u);
  assert.ok(root, 'proof asset must have an SVG root');
  assert.equal(attribute(root[1], 'xmlns'), 'http://www.w3.org/2000/svg');
  assert.equal(attribute(root[1], 'width'), '1200');
  assert.equal(attribute(root[1], 'height'), '630');
  assert.equal(attribute(root[1], 'viewBox'), '0 0 1200 630');

  assert.equal(verifier.stderr, '');
  assert.equal(proof.passed, true);
  const text = svgTextElements(svg);
  const contractLabels = {
    reddit_scout: 'SCOUT GATES',
    reddit_post: 'POST DRY RUN',
    reddit_seo: 'SEO STATES',
    reddit_voice: 'VOICE SPLIT',
    reddit_archive: 'ARCHIVE PLANNING',
  };
  for (const [contract, label] of Object.entries(contractLabels)) {
    assert.ok(Object.hasOwn(proof.functional, contract));
    assert.ok(text.some((element) => element.text === label), `card must name ${label}`);
  }

  assert.equal(textAt(text, 120, 465), proof.guards.network_guard_armed ? 'ARMED' : 'NOT ARMED');
  assert.equal(textAt(text, 355, 465), String(proof.guards.network_guard_trips));
  assert.equal(textAt(text, 555, 465), String(proof.guards.agent_browser_guard_trips));
  assert.equal(
    textAt(text, 790, 465),
    String(proof.functional.reddit_post.audit_executed_entries),
  );
  assert.equal(textAt(text, 1013, 443), proof.passed ? 'PASSED' : 'FAILED');
  assert.ok(
    text.some((element) => element.text.includes('Temporary state removed')),
    'card must state that temporary state was removed',
  );
  assert.equal(proof.temporary_state_removed, true);

  assert.ok(text.some((element) => element.text === 'OBSERVED 2026-08-07'));
  assert.ok(svg.includes('Evidence captured 2026-08-07'));
  assert.ok(
    text.some((element) => element.text
      === 'Local contract proof—not evidence of live rules, live visibility, real downloads, or writing quality.'),
  );
  assert.ok(text.some((element) => element.text === 'Five contracts.'));
  assert.ok(text.some((element) => element.text === 'Zero Reddit requests.'));

  const linkedProof = '[![Five Reddit skill contracts checked locally with no Chrome, Reddit request, or write](media/reddit-five-contract-proof.png)](media/reddit-five-contract-proof.svg)';
  assert.ok(readme.includes(linkedProof));
});

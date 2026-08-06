#!/usr/bin/env node
/**
 * rdtx — Reddit write CLI for coding agents, over a real human-launched Chrome.
 *
 * ARCHITECTURE (validated 2026-07-30, see EVIDENCE.md):
 *   Chrome is launched by the human with ONLY --remote-debugging-port. No
 *   --enable-automation, so navigator.webdriver === false. agent-browser attaches
 *   over CDP afterwards. Reddit's "Prove your humanity" interstitial is a transient
 *   JS proof-of-work that self-resolves in a few seconds; it is NOT an automation
 *   block. Writes then go through a same-origin fetch issued by the page itself, so
 *   Reddit's own cookies and CSRF material are used verbatim and we never
 *   reimplement its auth protocol.
 *
 * SAFETY: every write is dry-run unless --yes is passed. Every attempted and
 * executed write is appended to the audit log. Single account only.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFileSync, mkdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { evaluateScoutCandidate } from './scout-ranking.mjs';

const execFileAsync = promisify(execFile);

const STATE_DIR = process.env.RDTX_STATE_DIR || join(homedir(), '.rdtx');
const AUDIT_LOG = join(STATE_DIR, 'audit.jsonl');
const CDP_PORT = process.env.RDTX_CDP_PORT || '9223';
const AB = process.env.RDTX_AGENT_BROWSER || 'agent-browser';

const EXIT = { OK: 0, USAGE: 64, AUTH: 77, BLOCKED: 75, FAILED: 70, DRYRUN: 0 };

// ---------------------------------------------------------------- infrastructure

function log(...a) { console.error(...a); }
function out(obj) { process.stdout.write(JSON.stringify(obj, null, 2) + '\n'); }

function audit(record) {
  if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true });
  appendFileSync(AUDIT_LOG, JSON.stringify({ ts: new Date().toISOString(), ...record }) + '\n');
}

/**
 * Injected into every page eval. Reddit wraps window.fetch with its own instrumentation,
 * and a fetch issued while the page is still settling after the humanity interstitial
 * throws a bare "Failed to fetch". Retrying absorbs that without masking real errors.
 */
const PREAMBLE = `
const __rf = async (url, opts, tries = 4) => {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fetch(url, opts); }
    catch (e) { last = e; await new Promise(r => setTimeout(r, 1200 * (i + 1))); }
  }
  throw last;
};
`;

/** Run JS inside the attached page and parse its JSON result. */
async function evalInPage(js) {
  const wrapped = `(async () => { ${PREAMBLE} return await (${js}); })()`;
  const { stdout } = await execFileAsync(AB, ['--cdp', CDP_PORT, 'eval', wrapped], {
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
  });
  const text = stdout.trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error(`no JSON in eval output: ${text.slice(0, 300)}`);
  return JSON.parse(text.slice(start, end + 1));
}

async function navigate(url) {
  await execFileAsync(AB, ['--cdp', CDP_PORT, 'open', url], { timeout: 120_000 });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Human-plausible pacing. This exists to stay inside Reddit's rate limits and to
 * avoid hammering their servers — ordinary good-citizen behaviour, not evasion.
 */
async function pace(kind) {
  const base = { read: 900, write: 4200 }[kind] ?? 1200;
  const jitter = base * (0.55 + Math.random() * 0.9);
  await sleep(Math.round(jitter));
}

/** Clear the transient humanity interstitial, then confirm the real page rendered. */
async function settle(maxTries = 6) {
  for (let i = 0; i < maxTries; i++) {
    const s = await evalInPage(`(() => ({
      title: document.title.slice(0,80),
      challenge: /prove.your.humanity/i.test(document.title),
      bodyLen: document.body ? document.body.innerText.length : 0
    }))()`);
    if (!s.challenge && s.bodyLen > 500) return s;
    await sleep(2500);
    await execFileAsync(AB, ['--cdp', CDP_PORT, 'reload'], { timeout: 60_000 }).catch(() => {});
  }
  return null;
}

// ---------------------------------------------------------------------- commands

async function cmdDoctor() {
  const result = { cdp_port: CDP_PORT, cdp_reachable: false, challenge_cleared: false, logged_in: false, username: null, modhash: false };

  try {
    // Node-side call — __rf only exists inside the page.
    const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
    const v = await r.json();
    result.cdp_reachable = true;
    result.browser = v.Browser;
    result.headless_ua = /Headless/.test(v['User-Agent'] || '');
  } catch {
    out({ ok: false, ...result, error: 'CDP unreachable — run: rdtx launch', hint: 'Chrome must be started with --remote-debugging-port' });
    process.exit(EXIT.BLOCKED);
  }

  await navigate('https://www.reddit.com/');
  const settled = await settle();
  result.challenge_cleared = !!settled;

  const me = await evalInPage(`(async () => {
    const r = await __rf('/api/me.json', {credentials:'include', headers:{'Accept':'application/json'}});
    let name=null, mh=null;
    try { const d = await r.json(); const x = d.data||d; name = x.name||null; mh = x.modhash||null; } catch(e) {}
    return { status: r.status, name, modhash: mh };
  })()`);

  result.logged_in = !!me.name;
  result.username = me.name;
  result.modhash = !!me.modhash;
  result.webdriver = (await evalInPage(`(() => ({ webdriver: navigator.webdriver }))()`)).webdriver;

  const ok = result.cdp_reachable && result.challenge_cleared && result.logged_in;
  out({ ok, ...result, ...(ok ? {} : { next: result.logged_in ? 'unknown' : 'run: rdtx login  (then log in by hand in the Chrome window)' }) });
  process.exit(ok ? EXIT.OK : EXIT.AUTH);
}

async function cmdLaunch() {
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const profile = join(STATE_DIR, 'chrome-profile');
  mkdirSync(profile, { recursive: true });
  const { spawn } = await import('node:child_process');
  const child = spawn(chrome, [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    'https://www.reddit.com/',
  ], { detached: true, stdio: 'ignore' });
  child.unref();
  await sleep(4000);
  out({ ok: true, launched: true, cdp_port: CDP_PORT, profile,
        note: 'Chrome started WITHOUT automation flags (navigator.webdriver === false). Log in by hand, then: rdtx doctor' });
}

async function cmdLogin() {
  await navigate('https://www.reddit.com/login/');
  await settle();
  out({ ok: true, action: 'login_page_opened',
        instruction: 'Log in by hand in the Chrome window that is now open. rdtx never handles your password. Then run: rdtx doctor' });
}

/**
 * Every read and write here is a *same-origin* fetch, so it only works while the attached tab is
 * actually on reddit.com. The tab is shared and something else may have navigated it away — a
 * file:// page, a docs tab — and the failure then surfaces as a bare "Failed to fetch" that looks
 * like a network problem rather than a wrong-page problem. Check and correct it instead.
 */
async function ensureOrigin() {
  const loc = await evalInPage(`(() => ({ host: location.host, proto: location.protocol }))()`)
    .catch(() => null);
  if (loc && /(^|\.)reddit\.com$/.test(loc.host)) return;
  await navigate('https://www.reddit.com/');
  await settle();
}

/** Resolve the CSRF material Reddit currently expects. Answers the open modhash question empirically. */
async function getCsrf() {
  await ensureOrigin();
  return evalInPage(`(async () => {
    const r = await __rf('/api/me.json', {credentials:'include', headers:{'Accept':'application/json'}});
    let name=null, modhash=null;
    try { const d = await r.json(); const x = d.data||d; name=x.name||null; modhash=x.modhash||null; } catch(e) {}
    const m = document.cookie.match(/csrf_token=([^;]+)/);
    return { name, modhash, csrf_cookie: m ? m[1] : null };
  })()`);
}

async function cmdSubmit(argv) {
  const sub = argv._[0];
  const title = argv._[1];
  if (!sub || !title) {
    log('usage: rdtx submit <subreddit> <title> [--text <body> | --url <link>] [--yes]');
    process.exit(EXIT.USAGE);
  }
  const kind = argv.url ? 'link' : 'self';
  const plan = { action: 'submit', subreddit: sub, title, kind, text: argv.text || null, url: argv.url || null };

  let flairId = argv['flair-id'] || null;
  if (argv.flair) plan.flair = argv.flair;
  if (flairId) plan.flair_id = flairId;

  // A dry run is deliberately local. Remote flair and post-requirement checks are
  // part of execution because both require a browser-backed Reddit request.
  if (!argv.yes) {
    plan.remote_checks = { flair_resolution: 'not_run', post_requirements: 'not_run' };
    audit({ ...plan, executed: false, reason: 'dry-run' });
    out({
      ok: true,
      dry_run: true,
      plan,
      note: 'Nothing was posted. No Reddit request was made. Re-run with --yes to execute.',
    });
    return process.exit(EXIT.DRYRUN);
  }

  // Most large subreddits set is_flair_required, and Reddit rejects the submit with a
  // SUBMIT_VALIDATION_FLAIR_REQUIRED error rather than posting an unflaired thread. Resolve the
  // flair up front so a missing one fails here with the available choices, not after the write.
  if (!flairId && argv.flair) {
    const found = await evalInPage(`(async () => {
      const r = await __rf('/r/${sub}/api/link_flair_v2.json',{credentials:'include',headers:{'Accept':'application/json'}});
      if (!r.ok) return { status: r.status, flairs: [] };
      const fl = await r.json();
      return { status: 200, flairs: (Array.isArray(fl)?fl:[]).map(f => ({ id: f.id, text: f.text })) };
    })()`);
    const want = String(argv.flair).toLowerCase();
    const hit = (found.flairs || []).find((f) => (f.text || '').toLowerCase() === want)
             || (found.flairs || []).find((f) => (f.text || '').toLowerCase().includes(want));
    if (!hit) {
      out({ ok: false, error: 'flair_not_found', requested: argv.flair,
            available: (found.flairs || []).map((f) => f.text) });
      process.exit(EXIT.USAGE);
    }
    flairId = hit.id;
    plan.flair = hit.text;
  }
  if (flairId) plan.flair_id = flairId;

  const req = await evalInPage(`(async () => {
    const r = await __rf('/api/v1/${sub}/post_requirements.json',{credentials:'include',headers:{'Accept':'application/json'}});
    if (!r.ok) return { status: r.status };
    const q = await r.json();
    return { status: 200, flair_required: !!q.is_flair_required };
  })()`);
  if (req.flair_required && !flairId) {
    out({ ok: false, error: 'flair_required',
          hint: `r/${sub} requires flair — pass --flair "<text>" (or --flair-id <uuid>)` });
    process.exit(EXIT.USAGE);
  }
  plan.flair_required = !!req.flair_required;

  const auth = await getCsrf();
  if (!auth.name) {
    out({ ok: false, error: 'not_logged_in', hint: 'run: rdtx login' });
    process.exit(EXIT.AUTH);
  }

  await pace('write');

  const payload = JSON.stringify({
    sr: sub, kind, title,
    text: argv.text || '', url: argv.url || '',
    modhash: auth.modhash || '',
    flair_id: flairId || '',
  });

  const res = await evalInPage(`(async () => {
    const p = ${payload};
    const body = new URLSearchParams({
      api_type: 'json', sr: p.sr, kind: p.kind, title: p.title,
      ...(p.kind === 'self' ? { text: p.text } : { url: p.url }),
      ...(p.modhash ? { uh: p.modhash } : {}),
      ...(p.flair_id ? { flair_id: p.flair_id } : {}),
      sendreplies: 'true', validate_on_submit: 'true',
    });
    const r = await __rf('/api/submit', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json',
                 'X-Requested-With': 'XMLHttpRequest' },
      body: body.toString(),
    });
    const raw = await r.text();
    let parsed = null; try { parsed = JSON.parse(raw); } catch(e) {}
    return { status: r.status, raw: raw.slice(0, 1200), parsed };
  })()`);

  const errors = res.parsed?.json?.errors ?? [];
  const url = res.parsed?.json?.data?.url ?? res.parsed?.jquery?.flat?.().find?.((x) => typeof x === 'string' && x.includes('/comments/')) ?? null;

  if (res.status === 200 && errors.length === 0 && url) {
    const id = res.parsed?.json?.data?.id ?? null;
    audit({ ...plan, executed: true, permalink: url });

    // A 200 only means Reddit accepted the write. Large subreddits routinely AutoMod-filter a
    // new post into the mod queue, where it stays reachable by link but earns no visibility.
    // Check before reporting success, so "posted" never overstates what happened.
    let visibility = null;
    if (id && !argv['no-verify']) {
      await sleep(6000);
      const chk = await evalInPage(`(async () => {
        const r = await __rf('/r/${sub}/comments/${id}/.json?raw_json=1&limit=1',
          {credentials:'include', headers:{'Accept':'application/json'}});
        if (!r.ok) return { status: r.status };
        const p = (await r.json())[0].data.children[0].data;
        return { status: 200, removed_by_category: p.removed_by_category ?? null,
                 banned_at_utc: p.banned_at_utc ?? null, is_robot_indexable: p.is_robot_indexable ?? null };
      })()`).catch(() => null);
      if (chk?.status === 200) visibility = describeVisibility(chk);
    }

    out({ ok: true, posted: true, permalink: url, id, ...(visibility ? { visibility } : {}) });
    return process.exit(EXIT.OK);
  }

  audit({ ...plan, executed: false, reason: 'failed', status: res.status, errors });
  out({ ok: false, posted: false, status: res.status, errors, raw: res.raw });
  process.exit(EXIT.FAILED);
}

async function cmdComment(argv) {
  const target = argv._[0];
  const text = argv._[1];
  if (!target || !text) {
    log('usage: rdtx comment <permalink-or-t3_id/t1_id> <text> [--yes]');
    process.exit(EXIT.USAGE);
  }
  const plan = { action: 'comment', target, text };

  if (!argv.yes) {
    audit({ ...plan, executed: false, reason: 'dry-run' });
    out({ ok: true, dry_run: true, plan, note: 'Nothing was posted. Re-run with --yes to execute.' });
    return process.exit(EXIT.DRYRUN);
  }

  // Resolve a permalink to its t3_ fullname when needed.
  let thing = target;
  if (!/^t[135]_/.test(target)) {
    await navigate(target.startsWith('http') ? target : `https://www.reddit.com${target}`);
    await settle();
    const info = await evalInPage(`(async () => {
      const u = location.pathname.replace(/\\/$/,'') + '.json';
      const r = await __rf(u, {credentials:'include', headers:{'Accept':'application/json'}});
      const d = await r.json();
      const p = d?.[0]?.data?.children?.[0]?.data;
      return { name: p?.name || null, title: (p?.title||'').slice(0,80) };
    })()`);
    if (!info.name) {
      out({ ok: false, error: 'could_not_resolve_target', target });
      process.exit(EXIT.FAILED);
    }
    thing = info.name;
    plan.resolved = thing;
    plan.target_title = info.title;
  }

  const auth = await getCsrf();
  if (!auth.name) {
    out({ ok: false, error: 'not_logged_in', hint: 'run: rdtx login' });
    process.exit(EXIT.AUTH);
  }

  await pace('write');

  const payload = JSON.stringify({ thing, text, modhash: auth.modhash || '' });
  const res = await evalInPage(`(async () => {
    const p = ${payload};
    const body = new URLSearchParams({
      api_type: 'json', thing_id: p.thing, text: p.text,
      ...(p.modhash ? { uh: p.modhash } : {}),
    });
    const r = await __rf('/api/comment', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json',
                 'X-Requested-With': 'XMLHttpRequest' },
      body: body.toString(),
    });
    const raw = await r.text();
    let parsed = null; try { parsed = JSON.parse(raw); } catch(e) {}
    return { status: r.status, raw: raw.slice(0,1200), parsed };
  })()`);

  const errors = res.parsed?.json?.errors ?? [];
  const thingData = res.parsed?.json?.data?.things?.[0]?.data ?? null;

  if (res.status === 200 && errors.length === 0 && thingData) {
    audit({ ...plan, executed: true, comment_id: thingData.id, permalink: thingData.permalink });
    out({ ok: true, posted: true, comment_id: thingData.id, permalink: thingData.permalink ?? null });
    return process.exit(EXIT.OK);
  }

  audit({ ...plan, executed: false, reason: 'failed', status: res.status, errors });
  out({ ok: false, posted: false, status: res.status, errors, raw: res.raw });
  process.exit(EXIT.FAILED);
}

/**
 * Turn Reddit's moderation fields into a straight answer about whether a post is actually
 * public. This exists because a write can return 200, read back fine, and still be invisible:
 * AutoMod filtering leaves the post reachable by direct link while `is_robot_indexable` is
 * false, so it earns no search or AI-answer visibility until a human mod approves it. Anyone
 * posting for reach needs to see that distinction rather than trusting the 200.
 */
function describeVisibility(p) {
  if (p.banned_at_utc) return { state: 'removed', public: false, indexable: false,
    detail: 'removed by a moderator or the spam filter' };
  if (p.removed_by_category === 'automod_filtered') return { state: 'automod_filtered', public: false,
    indexable: p.is_robot_indexable === true,
    detail: 'held in the mod queue by AutoMod — reachable by direct link, but not indexable and not in public listings until a mod approves it' };
  if (p.removed_by_category) return { state: p.removed_by_category, public: false, indexable: false,
    detail: `removed: ${p.removed_by_category}` };
  if (p.is_robot_indexable === false) return { state: 'not_indexable', public: true, indexable: false,
    detail: 'live but flagged non-indexable — no search or AI-answer visibility' };
  return { state: 'live', public: true, indexable: p.is_robot_indexable !== false, detail: 'publicly visible and indexable' };
}

async function cmdRead(argv) {
  await ensureOrigin();
  const target = argv._[0];
  if (!target) { log('usage: rdtx read <permalink>'); process.exit(EXIT.USAGE); }
  await navigate(target.startsWith('http') ? target : `https://www.reddit.com${target}`);
  await settle();
  await pace('read');
  const data = await evalInPage(`(async () => {
    const u = location.pathname.replace(/\\/$/,'') + '.json?limit=20';
    const r = await __rf(u, {credentials:'include', headers:{'Accept':'application/json'}});
    if (!r.ok) return { status: r.status };
    const d = await r.json();
    const p = d?.[0]?.data?.children?.[0]?.data || {};
    const comments = (d?.[1]?.data?.children||[])
      .filter(c => c.kind === 't1')
      .map(c => ({ id: c.data.id, author: c.data.author, score: c.data.score, body: (c.data.body||'').slice(0,300) }));
    return { status: r.status, id: p.name, title: p.title, author: p.author, score: p.score,
             created_utc: p.created_utc, selftext: (p.selftext||'').slice(0,2000),
             num_comments: p.num_comments,
             removed_by_category: p.removed_by_category ?? null,
             banned_at_utc: p.banned_at_utc ?? null,
             approved_at_utc: p.approved_at_utc ?? null,
             is_robot_indexable: p.is_robot_indexable ?? null,
             comments };
  })()`);
  out({ ok: data.status === 200, ...data, visibility: describeVisibility(data) });
}

// ------------------------------------------------------------- media / archive

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';

/**
 * Dump the live session's reddit cookies as a Netscape cookies.txt.
 * yt-dlp refuses Reddit without credentials ("Account authentication is required"),
 * and reading Chrome's own cookie DB fails while Chrome holds it open — so we export
 * from the attached session instead, which works regardless of locks or keychain.
 */
async function exportCookiesNetscape(dest) {
  const tmp = join(STATE_DIR, 'state-dump.json');
  await execFileAsync(AB, ['--cdp', CDP_PORT, 'state', 'save', tmp], { timeout: 60_000 });
  const { readFileSync, writeFileSync } = await import('node:fs');
  const state = JSON.parse(readFileSync(tmp, 'utf8'));
  const rows = ['# Netscape HTTP Cookie File'];
  const seen = new Set();
  for (const c of state.cookies || []) {
    const dom = c.domain || '';
    if (!dom.includes('reddit')) continue;
    const key = `${dom}|${c.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const exp = c.expires == null || c.expires < 0 ? 0 : Math.floor(c.expires);
    rows.push([dom, dom.startsWith('.') ? 'TRUE' : 'FALSE', c.path || '/',
      c.secure ? 'TRUE' : 'FALSE', String(exp), c.name, String(c.value)].join('\t'));
  }
  writeFileSync(dest, rows.join('\n') + '\n', { mode: 0o600 });
  return rows.length - 1;
}

/** Direct download. i.redd.it is public; preview.redd.it needs the full signed URL + a Referer. */
async function downloadFile(url, dest) {
  const { writeFileSync } = await import('node:fs');
  const r = await fetch(url, {
    headers: { 'User-Agent': BROWSER_UA, Referer: 'https://www.reddit.com/', Accept: '*/*' },
  });
  if (!r.ok) return { ok: false, status: r.status, url };
  const buf = Buffer.from(await r.arrayBuffer());
  writeFileSync(dest, buf);
  const { createHash } = await import('node:crypto');
  return { ok: true, status: r.status, url, bytes: buf.length,
           sha256: createHash('sha256').update(buf).digest('hex').slice(0, 16) };
}

/** Classify a post's media and return concrete download jobs. */
function planMedia(p) {
  const jobs = [];
  // A crosspost carries no media of its own — the parent holds it.
  const src = p.crosspost_parent_list?.length ? p.crosspost_parent_list[0] : p;
  if (src.is_gallery && src.gallery_data?.items) {
    src.gallery_data.items.forEach((it, i) => {
      const m = src.media_metadata?.[it.media_id];
      const u = m?.s?.u || m?.s?.gif;
      if (u) jobs.push({ type: 'gallery', idx: i + 1, url: u, caption: it.caption || null,
                         ext: (m.m || 'image/jpeg').split('/')[1].replace('jpg', 'jpeg') });
    });
  } else if (src.is_video && src.secure_media?.reddit_video) {
    jobs.push({ type: 'video', url: `https://www.reddit.com${src.permalink}`,
                duration: src.secure_media.reddit_video.duration,
                has_audio: src.secure_media.reddit_video.has_audio });
  } else if (/i\.redd\.it/.test(src.url || '') || src.post_hint === 'image') {
    jobs.push({ type: 'image', url: src.url, ext: (src.url.split('.').pop() || 'jpg').split('?')[0] });
  } else if (src.url && !/reddit\.com/.test(src.url)) {
    jobs.push({ type: 'external', url: src.url });
  }
  return { jobs, crossposted_from: p.crosspost_parent_list?.length ? src.permalink : null };
}

async function cmdArchive(argv) {
  await ensureOrigin();
  const target = argv._[0];
  if (!target) { log('usage: rdtx archive <permalink> [--out <dir>] [--comments N] [--no-media]'); process.exit(EXIT.USAGE); }
  const { writeFileSync, mkdirSync: mk } = await import('node:fs');
  const limit = Number(argv.comments ?? 200);

  await navigate(target.startsWith('http') ? target : `https://www.reddit.com${target}`);
  await settle();
  await pace('read');

  const fetched = await evalInPage(`(async () => {
    const u = location.pathname.replace(/\\/$/,'') + '.json?raw_json=1&limit=${limit}';
    const r = await __rf(u, {credentials:'include', headers:{'Accept':'application/json'}});
    if (!r.ok) return { status: r.status };
    const d = await r.json();
    return { status: 200, post: d[0].data.children[0].data, comments: d[1].data.children };
  })()`);

  if (fetched.status !== 200 || !fetched.post) {
    out({ ok: false, error: 'fetch_failed', status: fetched.status });
    process.exit(EXIT.FAILED);
  }

  const p = fetched.post;
  const root = argv.out || join(process.cwd(), 'archive');
  const dir = join(root, `${p.subreddit}_${p.id}`);
  mk(join(dir, 'media'), { recursive: true });

  writeFileSync(join(dir, 'post.json'), JSON.stringify(p, null, 2));
  writeFileSync(join(dir, 'comments.json'), JSON.stringify(fetched.comments, null, 2));

  const flat = [];
  const walk = (kids, depth = 0) => (kids || []).forEach((k) => {
    if (k.kind !== 't1') return;
    flat.push({ depth, id: k.data.name, author: k.data.author, score: k.data.score,
                created_utc: k.data.created_utc, body: k.data.body });
    if (k.data.replies?.data) walk(k.data.replies.data.children, depth + 1);
  });
  walk(fetched.comments);

  const age = ((Date.now() / 1000 - p.created_utc) / 31_557_600).toFixed(2);
  writeFileSync(join(dir, 'post.md'),
    `# ${p.title}\n\n` +
    `- **r/${p.subreddit}** · u/${p.author} · score ${p.score} · ${p.num_comments} comments\n` +
    `- posted ${new Date(p.created_utc * 1000).toISOString()} (${age} years ago)\n` +
    `- permalink: https://www.reddit.com${p.permalink}\n` +
    (p.link_flair_text ? `- flair: ${p.link_flair_text}\n` : '') + `\n---\n\n` +
    (p.selftext || '_(no body text)_') + `\n\n---\n\n## Comments (${flat.length})\n\n` +
    flat.map((c) => `${'  '.repeat(c.depth)}- **u/${c.author}** (${c.score}): ${(c.body || '').replace(/\n+/g, ' ')}`).join('\n') + '\n');

  const { jobs, crossposted_from } = planMedia(p);
  const media = [];

  if (!argv['no-media']) {
    for (const j of jobs) {
      if (j.type === 'video') {
        const ck = join(STATE_DIR, 'cookies.txt');
        const n = await exportCookiesNetscape(ck);
        try {
          await execFileAsync('yt-dlp', ['--no-warnings', '--no-progress', '--cookies', ck,
            '-f', 'bv*+ba/b', '--merge-output-format', 'mp4',
            '-o', join(dir, 'media', 'video.%(ext)s'), j.url], { timeout: 300_000 });
          const { statSync } = await import('node:fs');
          media.push({ ...j, file: 'media/video.mp4', bytes: statSync(join(dir, 'media', 'video.mp4')).size,
                       cookies_exported: n, ok: true });
        } catch (e) {
          media.push({ ...j, ok: false, error: String(e.message || e).slice(0, 200) });
        }
      } else {
        const name = j.type === 'gallery' ? `gallery_${String(j.idx).padStart(2, '0')}.${j.ext}`
                                          : `image.${j.ext || 'jpg'}`;
        const res = await downloadFile(j.url, join(dir, 'media', name));
        media.push({ ...j, file: res.ok ? `media/${name}` : null, ...res });
      }
    }
  }

  const manifest = {
    archived_at: new Date().toISOString(),
    post: { id: p.name, permalink: p.permalink, subreddit: p.subreddit, author: p.author,
            title: p.title, score: p.score, num_comments: p.num_comments,
            created_utc: p.created_utc, age_years: Number(age), over_18: p.over_18 },
    crossposted_from,
    comments_captured: flat.length,
    media_kind: jobs[0]?.type ?? 'none',
    media,
    files: ['post.json', 'post.md', 'comments.json', ...media.filter((m) => m.file).map((m) => m.file)],
  };
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));

  out({ ok: true, dir, ...manifest });
}

async function cmdInbox(argv) {
  await ensureOrigin();
  const which = argv.unread ? 'unread' : 'inbox';
  const limit = Number(argv.limit ?? 25);
  await navigate('https://www.reddit.com/');
  await settle();
  await pace('read');
  const d = await evalInPage(`(async () => {
    const r = await __rf('/message/${which}.json?raw_json=1&limit=${limit}',
      {credentials:'include', headers:{'Accept':'application/json'}});
    if (!r.ok) return { status: r.status };
    const j = await r.json();
    return { status: 200, items: (j.data.children||[]).map(c => ({
      kind: c.kind, id: c.data.name, type: c.data.type || null, unread: !!c.data.new,
      author: c.data.author, subject: c.data.subject || null,
      subreddit: c.data.subreddit || null, created_utc: c.data.created_utc,
      body: c.data.body || null,
      context: c.data.context ? 'https://www.reddit.com' + c.data.context : null })) };
  })()`);
  if (d.status !== 200) { out({ ok: false, error: 'inbox_failed', status: d.status }); process.exit(EXIT.FAILED); }
  out({ ok: true, box: which, count: d.items.length, unread: d.items.filter((i) => i.unread).length, items: d.items });
}

async function cmdMe() {
  await ensureOrigin();
  await navigate('https://www.reddit.com/');
  await settle();
  await pace('read');
  const d = await evalInPage(`(async () => {
    const me = await __rf('/api/me.json',{credentials:'include',headers:{'Accept':'application/json'}});
    const mj = await me.json();
    const name = (mj.data||mj).name;
    if (!name) return { logged_in:false };
    const a = await __rf('/user/'+name+'/about.json?raw_json=1',{credentials:'include',headers:{'Accept':'application/json'}});
    const u = (await a.json()).data;
    // Per-subreddit breakdown needs the OAuth 'history' scope; a cookie session gets 403.
    const kr = await __rf('/api/v1/me/karma.json',{credentials:'include',headers:{'Accept':'application/json'}});
    return { logged_in:true, name:u.name,
      link_karma:u.link_karma, comment_karma:u.comment_karma,
      awardee_karma:u.awardee_karma, awarder_karma:u.awarder_karma, total_karma:u.total_karma,
      created_utc:u.created_utc, is_gold:u.is_gold, is_mod:u.is_mod,
      has_verified_email:u.has_verified_email,
      per_subreddit_karma_status: kr.status };
  })()`);
  if (!d.logged_in) { out({ ok: false, error: 'not_logged_in', hint: 'run: rdtx login' }); process.exit(EXIT.AUTH); }
  const ageDays = Math.floor((Date.now() / 1000 - d.created_utc) / 86400);
  out({ ok: true, ...d, account_age_days: ageDays, account_age_years: Number((ageDays / 365.25).toFixed(2)),
        per_subreddit_karma: d.per_subreddit_karma_status === 200 ? 'available'
          : `unavailable (HTTP ${d.per_subreddit_karma_status}) — /api/v1/me/karma.json needs the OAuth 'history' scope, not reachable from a cookie session` });
}

/**
 * What a subreddit demands before it will accept a post. Most visibility is lost here rather
 * than after publishing: an unflaired submission to a flair-required subreddit is rejected
 * outright, and a rule violation gets the post removed, which costs more than not posting.
 */
async function cmdRequirements(argv) {
  await ensureOrigin();
  const sub = argv._[0];
  if (!sub) { log('usage: rdtx requirements <subreddit>'); process.exit(EXIT.USAGE); }
  await navigate(`https://www.reddit.com/r/${sub}/`);
  await settle();
  await pace('read');
  const d = await evalInPage(`(async () => {
    const g = async (u) => {
      const r = await __rf(u,{credentials:'include',headers:{'Accept':'application/json'}});
      let data = null;
      try { data = await r.json(); } catch {}
      return { status: r.status, ok: r.ok, data,
        retry_after: r.headers.get('retry-after'),
        rate_remaining: r.headers.get('x-ratelimit-remaining'),
        rate_reset: r.headers.get('x-ratelimit-reset') };
    };
    const about = await g('/r/${sub}/about.json?raw_json=1');
    const req   = await g('/api/v1/${sub}/post_requirements.json');
    const rules = await g('/r/${sub}/about/rules.json?raw_json=1');
    const flair = await g('/r/${sub}/api/link_flair_v2.json');
    const endpoints = { about: about.status, post_requirements: req.status,
      rules: rules.status, flair: flair.status };
    const rate_limit = { retry_after: [about, req, rules, flair].map(x => x.retry_after).find(Boolean) || null,
      remaining: [about, req, rules, flair].map(x => x.rate_remaining).find(Boolean) || null,
      reset: [about, req, rules, flair].map(x => x.rate_reset).find(Boolean) || null };
    if (![about, req, rules, flair].some(x => x.ok)) {
      const missing = [about, req, rules, flair].every(x => x.status === 404);
      return { status: missing ? 404 : 503, endpoints, rate_limit };
    }
    const a = (about.data && about.data.data) || {};
    const q = req.ok ? req.data : null;
    const rl = rules.ok ? rules.data : null;
    const fl = flair.ok ? flair.data : null;
    return { status: 200, partial: ![about, req, rules, flair].every(x => x.ok),
      post_gate_complete: req.ok && rules.ok,
      subreddit: a.display_name || ${JSON.stringify(sub)},
      subscribers: a.subscribers ?? null,
      over_18: a.over18 ?? null, subreddit_type: a.subreddit_type ?? null,
      submission_type: a.submission_type ?? null,
      flair_required: q ? !!q.is_flair_required : null,
      title_length: q ? [q.title_text_min_length, q.title_text_max_length] : null,
      body_restriction: q ? q.body_restriction_policy : null,
      domain_blacklist: q ? (q.domain_blacklist||[]).slice(0,10) : null,
      flairs: Array.isArray(fl) ? fl.map(f=>f.text).filter(Boolean) : [],
      rules: (rl && rl.rules || []).map(r => ({ short_name: r.short_name,
        description: r.description || '', violation_reason: r.violation_reason || '', kind: r.kind })),
      endpoints, rate_limit };
  })()`);
  if (d.status === 404) { out({ ok: false, error: 'subreddit_not_found', subreddit: sub, endpoints: d.endpoints, rate_limit: d.rate_limit }); process.exit(EXIT.FAILED); }
  if (d.status !== 200) { out({ ok: false, error: 'requirements_unavailable', subreddit: sub, endpoints: d.endpoints, rate_limit: d.rate_limit }); process.exit(EXIT.FAILED); }
  out({ ok: true, ...d });
}

/**
 * Find subreddits worth posting to, and — the part every other prospecting tool skips — whether
 * you are actually allowed to post there. A thread you cannot post to, or a subreddit that removes
 * self-promotion, is not a lead. Scoring is deliberately transparent: every component is reported
 * so a human can disagree with the ranking rather than trust a black-box number.
 */
async function cmdScout(argv) {
  await ensureOrigin();
  const query = argv._[0];
  if (!query) { log('usage: rdtx scout "<query>" [--limit 8] [--time month] [--min-subs 1000]'); process.exit(EXIT.USAGE); }
  const limit = Number(argv.limit ?? 8);
  const time = argv.time || 'year';
  const minSubs = Number(argv['min-subs'] ?? 1000);
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
    out({ ok: false, error: 'invalid_limit', hint: '--limit must be an integer from 1 to 20' });
    process.exit(EXIT.USAGE);
  }
  // Rule and post-requirement checks cost several Reddit requests per candidate. Scanning far
  // beyond the requested result count burns the authenticated session's read budget and can make
  // the required pre-post gate fail with HTTP 429 immediately afterwards.
  const scanLimit = Math.min(12, Math.max(4, limit));

  await navigate('https://www.reddit.com/');
  await settle();
  await pace('read');

  // Which subreddits actually host this conversation, weighted by how much of it they host.
  const found = await evalInPage(`(async () => {
    const r = await __rf('/search.json?q=' + encodeURIComponent(${JSON.stringify(query)}) +
      '&sort=relevance&t=${time}&limit=100&raw_json=1',
      {credentials:'include', headers:{'Accept':'application/json'}});
    if (!r.ok) return { status: r.status };
    const ch = (await r.json()).data.children || [];
    const bySub = {};
    for (const c of ch) {
      const p = c.data;
      const s = (bySub[p.subreddit] ||= { sub: p.subreddit, hits: 0, score_sum: 0, comment_sum: 0, examples: [] });
      s.hits++; s.score_sum += p.score || 0; s.comment_sum += p.num_comments || 0;
      if (s.examples.length < 3) s.examples.push({ title: (p.title||'').slice(0,90),
        score: p.score, comments: p.num_comments, permalink: p.permalink,
        age_days: Math.round((Date.now()/1000 - p.created_utc)/86400) });
    }
    return { status: 200, total: ch.length,
      subs: Object.values(bySub).sort((a,b)=>b.hits-a.hits).slice(0, ${scanLimit}) };
  })()`);

  if (found.status !== 200) { out({ ok: false, error: 'search_failed', status: found.status }); process.exit(EXIT.FAILED); }

  const results = [];
  for (const cand of found.subs) {
    await pace('read');
    const meta = await evalInPage(`(async () => {
      const g = async (u) => { const r = await __rf(u,{credentials:'include',headers:{'Accept':'application/json'}});
                               return r.ok ? await r.json() : null; };
      const a = await g('/r/${cand.sub}/about.json?raw_json=1');
      const rl = await g('/r/${cand.sub}/about/rules.json?raw_json=1');
      const rq = await g('/api/v1/${cand.sub}/post_requirements.json');
      if (!a) return { status: 404 };
      const d = a.data || {};
      const rules = (rl && rl.rules || []).map(x => ({ name: x.short_name || '', desc: (x.description||'').slice(0,400) }));
      return { status: 200, display_name: d.display_name || ${JSON.stringify(cand.sub)},
        title: d.title || '', public_description: (d.public_description || '').slice(0,1000),
        subscribers: d.subscribers, active: d.accounts_active,
        over_18: d.over18, type: d.subreddit_type, submission_type: d.submission_type,
        flair_required: rq ? !!rq.is_flair_required : null,
        rules: rules.map(r => r.name),
        promo_rules: rules.filter(r => /promo|advertis|spam|self|blog|referral|solicit/i.test(r.name + ' ' + r.desc))
                          .map(r => r.name).slice(0,4),
        bans_promo: rules.some(r => /no (product )?promo|no self[- ]promo|no advertis|no blogspam|i made this/i.test(r.name + ' ' + r.desc)) };
    })()`);
    if (meta.status !== 200 || (meta.subscribers ?? 0) < minSubs) continue;

    // Search share says where matching posts happened to land; it does not prove that the
    // community itself is about the query. Keep topical fit and posting permission as separate,
    // auditable gates so an incidental keyword hit cannot become a recommendation.
    const relevance = Math.min(1, cand.hits / Math.max(1, found.subs[0].hits));
    const engagement = Math.min(1, (cand.comment_sum / Math.max(1, cand.hits)) / 40);
    const reach = Math.min(1, Math.log10(Math.max(10, meta.subscribers)) / 7);
    const permitted = meta.bans_promo ? 0 : (meta.promo_rules.length ? 0.55 : 1);
    const evaluation = evaluateScoutCandidate({
      query,
      metadata: { display_name: meta.display_name, title: meta.title,
        public_description: meta.public_description },
      examples: cand.examples,
      searchHits: cand.hits,
      components: { relevance, engagement, reach, permitted },
      bansPromo: meta.bans_promo,
      promoRules: meta.promo_rules,
    });

    results.push({
      subreddit: cand.sub, score: evaluation.score, verdict: evaluation.verdict,
      recommended: evaluation.recommended,
      subscribers: meta.subscribers, search_hits: cand.hits,
      avg_comments: Math.round(cand.comment_sum / Math.max(1, cand.hits)),
      flair_required: meta.flair_required,
      promo_rules: meta.promo_rules, bans_promo: meta.bans_promo,
      topical_fit: evaluation.topicalFit,
      components: { relevance: +relevance.toFixed(2), engagement: +engagement.toFixed(2),
                    reach: +reach.toFixed(2), permitted,
                    topical_fit: evaluation.topicalFit.score },
      examples: cand.examples,
    });
  }

  results.sort((a, b) => b.score - a.score);
  // Backward compatibility: `postable` keeps its original rule-permitted/non-banned meaning.
  // Campaign selection must use `recommended_count` and each result's `recommended` flag.
  const postable = results.filter((r) => !r.bans_promo);
  const recommended = results.filter((r) => r.recommended);
  const notRecommended = results.filter((r) => !r.bans_promo && !r.recommended);
  out({ ok: true, query, time_window: time, subreddits_examined: results.length,
        postable: postable.length, banned: results.length - postable.length,
        recommended_count: recommended.length, not_recommended: notRecommended.length,
        note: '`postable` retains its rule-permitted/non-banned meaning for compatibility; campaign targets require recommended=true. Topical fit comes from community metadata, while example evidence is supporting-only. Read promo_rules before posting, and post distinct content per subreddit.',
        results: results.slice(0, limit) });
}

/**
 * Sample what a subreddit actually upvotes, so a draft can be written in its register rather than
 * in the flat explanatory voice that reads as machine-written. Existing tone skills derive voice
 * from *your* brand guidelines; this derives it from the community's own top posts.
 *
 * The split matters: this command only measures. Turning measurements into a voice is judgement,
 * and that belongs to the agent reading the samples — see the reddit-voice SKILL.md.
 */
async function cmdVoice(argv) {
  await ensureOrigin();
  const sub = argv._[0];
  if (!sub) { log('usage: rdtx voice <subreddit> [--sample 20] [--sort top|hot] [--time month]'); process.exit(EXIT.USAGE); }
  const n = Math.min(Number(argv.sample ?? 20), 50);
  const sort = argv.sort || 'top';
  const time = argv.time || 'month';
  await pace('read');

  const data = await evalInPage(`(async () => {
    const r = await __rf('/r/${sub}/${sort}.json?limit=${n}&t=${time}&raw_json=1',
      {credentials:'include', headers:{'Accept':'application/json'}});
    if (!r.ok) return { status: r.status };
    const posts = (await r.json()).data.children.filter(c => !c.data.stickied).map(c => c.data);
    return { status: 200, posts: posts.map(p => ({
      title: p.title, score: p.score, comments: p.num_comments, flair: p.link_flair_text || null,
      is_self: p.is_self, body: (p.selftext || '').slice(0, 1400),
      author_is_op_active: p.author !== '[deleted]', permalink: p.permalink,
      age_days: Math.round((Date.now()/1000 - p.created_utc)/86400) })) };
  })()`);
  if (data.status !== 200) { out({ ok: false, error: 'fetch_failed', status: data.status }); process.exit(EXIT.FAILED); }

  // Top comments from the most-discussed threads — comment register differs from post register.
  const busiest = [...data.posts].sort((a, b) => b.comments - a.comments).slice(0, 4);
  const comments = [];
  for (const p of busiest) {
    await pace('read');
    const c = await evalInPage(`(async () => {
      const r = await __rf('${p.permalink}.json?limit=12&sort=top&raw_json=1',
        {credentials:'include', headers:{'Accept':'application/json'}});
      if (!r.ok) return { items: [] };
      const d = await r.json();
      return { items: (d[1].data.children||[]).filter(x=>x.kind==='t1').slice(0,6)
        .map(x => ({ score: x.data.score, body: (x.data.body||'').slice(0,500) })) };
    })()`).catch(() => ({ items: [] }));
    comments.push(...c.items);
  }

  const titles = data.posts.map((p) => p.title);
  const bodies = data.posts.filter((p) => p.is_self && p.body.length > 40).map((p) => p.body);
  const words = (s) => s.toLowerCase().match(/[a-z][a-z'-]{2,}/g) || [];
  const STOP = new Set('the and for you your that this with have has are was but not from what all can will just like get about how why when who out one more some there their they them then than into out its it\'s i\'m i\'ve don\'t doesn\'t'.split(/\s+/));

  // Distinctive vocabulary and recurring bigrams — the closest programmatic proxy for the
  // shared references and running jokes a regular would recognise.
  const freq = {}; const bigrams = {};
  for (const t of [...titles, ...bodies, ...comments.map((c) => c.body)]) {
    const w = words(t).filter((x) => !STOP.has(x));
    w.forEach((x) => { freq[x] = (freq[x] || 0) + 1; });
    for (let i = 0; i < w.length - 1; i++) { const b = `${w[i]} ${w[i+1]}`; bigrams[b] = (bigrams[b] || 0) + 1; }
  }
  const top = (o, k) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, k).map(([t, c]) => ({ t, c }));
  const pct = (arr, f) => Math.round(100 * arr.filter(f).length / Math.max(1, arr.length));
  const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length/2)] : 0; };

  out({ ok: true, subreddit: sub, sort, time, sampled: data.posts.length,
    title_shape: {
      median_chars: med(titles.map((t) => t.length)),
      pct_question: pct(titles, (t) => t.trim().endsWith('?')),
      pct_first_person: pct(titles, (t) => /\b(I|I'm|I've|my|we|our)\b/i.test(t)),
      pct_all_lowercase: pct(titles, (t) => t === t.toLowerCase()),
      pct_has_number: pct(titles, (t) => /\d/.test(t)),
      pct_colon_or_dash: pct(titles, (t) => /[:—–-]/.test(t)),
    },
    body_shape: {
      self_post_pct: pct(data.posts, (p) => p.is_self),
      median_chars: med(bodies.map((b) => b.length)),
      pct_code_block: pct(bodies, (b) => /```|\n {4}\S/.test(b)),
      pct_headers: pct(bodies, (b) => /^#{1,4}\s/m.test(b)),
      pct_bold: pct(bodies, (b) => /\*\*/.test(b)),
      pct_bullets: pct(bodies, (b) => /^[-*]\s/m.test(b)),
      pct_links: pct(bodies, (b) => /https?:\/\//.test(b)),
    },
    comment_shape: {
      sampled: comments.length,
      median_chars: med(comments.map((c) => c.body.length)),
      pct_under_200: pct(comments, (c) => c.body.length < 200),
    },
    distinctive_words: top(freq, 25),
    recurring_phrases: top(bigrams, 18).filter((b) => b.c > 1),
    flairs_used: top(data.posts.reduce((a, p) => (p.flair && (a[p.flair] = (a[p.flair]||0)+1), a), {}), 8),
    samples: {
      titles: data.posts.slice(0, 14).map((p) => ({ score: p.score, title: p.title })),
      openings: bodies.slice(0, 8).map((b) => b.slice(0, 240).replace(/\s+/g, ' ')),
      comments: comments.sort((a, b) => b.score - a.score).slice(0, 10),
    },
    note: 'Measurements only. Read the samples and write in that register — do not compute an average and imitate it.' });
}

async function cmdAudit() {
  if (!existsSync(AUDIT_LOG)) { out({ ok: true, entries: [] }); return; }
  const { readFileSync } = await import('node:fs');
  const lines = readFileSync(AUDIT_LOG, 'utf8').trim().split('\n').filter(Boolean);
  out({ ok: true, count: lines.length, entries: lines.slice(-30).map((l) => JSON.parse(l)) });
}

// ------------------------------------------------------------------------- main

function parseArgs(raw) {
  const argv = { _: [] };
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i];
    if (a === '--yes' || a === '-y') argv.yes = true;
    else if (a === '--dry-run') argv.yes = false;
    else if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = raw[i + 1];
      if (v && !v.startsWith('--')) { argv[k] = v; i++; } else argv[k] = true;
    } else argv._.push(a);
  }
  return argv;
}

const HELP = `rdtx — Reddit write CLI for agents, over your own logged-in Chrome

  rdtx launch                          start Chrome with a debug port (no automation flags)
  rdtx login                           open the login page; you log in by hand
  rdtx doctor                          check CDP, humanity challenge, and login state
  rdtx submit <sub> <title> [...]      create a post      (dry-run unless --yes)
      --flair "<text>"                 required by most large subreddits
      --text <body>                    self post
      --url <link>                     link post
  rdtx comment <permalink|tN_id> <text>  comment/reply    (dry-run unless --yes)
  rdtx read <permalink>                read a post + comments (verification)
  rdtx archive <permalink> [...]       full bundle: text, comments, images,
      --out <dir> --comments <n>       galleries, v.redd.it video (audio merged)
      --no-media                       metadata only
  rdtx scout "<query>" [--limit n]      rank subreddits AND check if promo is allowed
  rdtx voice <sub> [--sample 20]       sample what a sub upvotes, to write in its register
  rdtx requirements <sub>              flair/rules/gates BEFORE you post
  rdtx inbox [--unread] [--limit n]    replies, mentions, messages
  rdtx me                              karma totals + account age
  rdtx audit                           show the write audit log

  Every write is a DRY RUN unless you pass --yes.
  Single account only. rdtx never handles your password.
`;

const [cmd, ...rest] = process.argv.slice(2);
const argv = parseArgs(rest);

const table = {
  launch: cmdLaunch, login: cmdLogin, doctor: cmdDoctor,
  submit: cmdSubmit, comment: cmdComment, reply: cmdComment,
  read: cmdRead, archive: cmdArchive, inbox: cmdInbox, me: cmdMe,
  requirements: cmdRequirements, reqs: cmdRequirements, scout: cmdScout, voice: cmdVoice, audit: cmdAudit,
};

if (!cmd || cmd === '--help' || cmd === '-h' || !table[cmd]) {
  process.stdout.write(HELP);
  const helpRequested = !cmd || cmd === '--help' || cmd === '-h';
  process.exit(helpRequested ? EXIT.OK : EXIT.USAGE);
}

table[cmd](argv).catch((e) => {
  out({ ok: false, error: String(e.message || e) });
  process.exit(EXIT.FAILED);
});

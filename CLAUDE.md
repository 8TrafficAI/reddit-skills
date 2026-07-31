# reddit-skills

Public Agent Skills repo for Reddit. Installable with `npx skills add L4A-ai/reddit-skills`.
Internally this is part of the Agent GTM Skills effort; externally it is a Reddit toolkit, and the
naming is deliberate — see **Discovery** below.

## Layout

```
packages/rdtx/          single source of truth: rdtx.mjs, browser-session.md, sync.sh
skills/<name>/
├── SKILL.md            frontmatter (name, description) + instructions
├── scripts/            generated copy of the CLI — do not edit here
└── references/         generated + skill-specific docs
skills.sh.json          groupings for skills.sh
```

**Edit `packages/rdtx/`, then run `bash packages/rdtx/sync.sh`.** `npx skills add owner/repo@skill`
copies one skill directory and nothing else, so every skill carries its own copy of the CLI. CI
re-runs sync and fails if it produces a diff, which means editing a copy instead of the source is
caught rather than silently diverging.

## Discovery: how skills.sh find actually ranks

Measured 2026-07-30 against `https://www.skills.sh/api/search?q=…` (fuzzy, returns 100 results):

- **Ranking is name-match quality × installs, not installs alone.** `reddit-ads` (802 installs)
  outranks `reddapi` (2,864) because the former is an exact `reddit-` prefix. 23 of 99 adjacent
  pairs are install-count inversions.
- **Exact name match wins the top tier**, then `reddit-*` prefix, then fuzzy/repo-only matches,
  which get demoted hard regardless of installs.
- **Body content is indexed, not just the description.** Searching `rdtx` returned exactly one
  result — ours, at #1. Owning a distinctive term means owning that query.
- **The repo name matters too**: `lignertys/reddit-research-skill` appears twice in the top 10.
- Install format is `owner/repo@skill`, so the **skill name is the addressable keyword**.

Consequences for this repo: skill names lead with `reddit-`, the repo is named `reddit-skills`
rather than an internal brand, and each skill targets a query where nothing currently ranks
(`reddit seo`, `reddit geo`, `reddit archive`, `reddit visibility` all return generic marketing
skills today). Do not rename a skill without re-checking the search — the name is the surface.

## Rules

- **A skill must be self-contained.** Anything referenced outside `skills/<name>/` breaks at
  install time, not in CI. Assert against the *installed* copy.
- **The `description` frontmatter is the trigger and the keyword surface.** It decides whether an
  agent consults the skill and how the entry matches search. Keep the "use when" phrasings there,
  not in the body.
- **Claims must be measured.** Where a skill asserts platform behaviour, the evidence belongs in
  `references/` with the observation date. Mark inferences as inferences.
- **Never commit credentials.** No cookie dumps, tokens, Chrome profiles, or audit logs. Redact
  operator account names from docs and media; derive them at runtime.
- **Single-account scope.** Multi-account operation, proxy rotation, and fingerprint spoofing are
  out of scope by design, and that boundary is stated in the public README rather than left
  implicit.

## Publishing

There is no publish step — skills.sh resolves `owner/repo` directly from GitHub, so pushing to
`main` is the release, and the repo must be public. The leaderboard is driven by install
telemetry, not registration, which is why there is no sync workflow here, only validation.

Two CLI flags bite in CI: the agent id is `claude-code` (not `claude`), and without the CLI's own
`--yes` it stops on an interactive scope prompt that CI cannot answer.

`CLAUDE.md` and `AGENTS.md` here are byte-identical twins. Edit both or neither.

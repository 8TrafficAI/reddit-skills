# Coverage eval — 2026-07-30

**29 PASS / 0 FAIL / 3 ABSENT.** Every capability was *executed*, not inferred from source.
Reproduce with `bash scripts/coverage.sh <outdir>`.

Writes were exercised only against the operator's own r/test post, and the eval reverses its
own `subscribe` so it leaves no state behind.

## The three transports

| | tool | mechanism | headless | Reddit semantics |
|---|---|---|---|---|
| **T1** | `rdt-cli` 0.4.1 | `httpx` + extracted cookies + Chrome-133 header fingerprint | ✅ yes | 23 commands |
| **T2** | `rdtx` | same-origin `fetch` inside human-launched Chrome over CDP | ❌ needs Chrome | 10 commands |
| **T3** | `agent-browser` 0.32.3 | raw browser control, 75 verbs | ⚠️ | none — you write them |

## The 15 commands originally asked for — 15/15

| capability | T1 `rdt-cli` | T2 `rdtx` | verified by |
|---|---|---|---|
| hot | ✅ | — | `rdt sub aww --sort hot` |
| frontpage | ✅ `feed` | — | returns the authed home feed |
| popular | ✅ | — | `rdt popular` |
| search | ✅ | — | `rdt search 'karma farming'` |
| subreddit | ✅ + `sub-info` | — | subscriber count returned |
| read | ✅ | ✅ | both parse post + comment tree |
| user | ✅ | — | karma fields returned |
| user-posts | ✅ | — | listing returned |
| user-comments | ✅ | — | listing returned |
| upvote | ✅ | — | **`likes: true` on re-read** |
| upvoted | ✅ | — | target appears in the list |
| save | ✅ | — | **`saved: true` on re-read** |
| saved | ✅ | — | target appears in the list |
| comment | ✅ | ✅ | **`num_comments` 3 → 5** |
| subscribe | ✅ | — | succeeded, then reversed |

## Beyond the original list

| capability | T1 | T2 | note |
|---|---|---|---|
| **submit (post creation)** | ❌ ABSENT | ✅ | `t3_EXAMPLEPOST2` created in r/test. `rdt_cli/commands/post.py` is read/show/comments — not submission. |
| reply | ✅ | ✅ | |
| **media archive** | ❌ ABSENT | ✅ | images, galleries, v.redd.it with **audio merged** (h264+aac), crosspost→parent resolution |
| **inbox** | ❌ ABSENT | ✅ | `/message/inbox.json`, with `type` and `unread` |
| me / karma totals | ✅ | ✅ | 488 link / 954 comment / 1442 total |
| pagination cursors | ✅ `--after` ×9 | ❌ | 8 in `browse.py` + 1 in `search.py` |
| dry-run write gate | ❌ | ✅ | refuses to post without `--yes` |

## The one real remaining gap

**Per-subreddit karma breakdown.** `/api/v1/me/karma.json` returns **403** on a cookie session —
it needs the OAuth `history` scope, which a browser session cannot mint. `/api/v1/me/prefs.json`
likewise 401s. Totals are available via `/user/<name>/about.json`; the per-subreddit split is not
reachable by any transport here, and closing it means registering an OAuth app (self-service
registration closed in Nov 2025, so that's an approval queue, not a form).

Everything else in the surface is covered.

## Media, as measured

| type | specimen | method | result |
|---|---|---|---|
| image (`i.redd.it`) | `/r/aww/…/1val5uy/` | direct GET, no cookies needed | 238 KB JPEG |
| gallery | `/r/aww/…/1vaokx9/` | `media_metadata[id].s.u`, full signed URL + `Referer` | 5/5 JPEGs |
| **v.redd.it video** | `/r/aww/…/1varxvd/` | `yt-dlp --cookies` + ffmpeg merge | 1.57 MB mp4, **h264 + aac** |
| crosspost | `/r/pics/…/1vaocjd/` | follows `crosspost_parent_list[0]` | 18 images from the parent |

Two traps worth knowing:

- **`preview.redd.it` 403s on a truncated URL.** The `s=` signature must be passed whole. An
  earlier probe of mine failed purely because I'd sliced the URL to 80 chars for display.
- **yt-dlp refuses Reddit without credentials** ("Account authentication is required"). Reading
  Chrome's own cookie DB fails while Chrome holds it open, so `rdtx` exports Netscape
  `cookies.txt` from the live CDP session instead — works regardless of locks or keychain.

## Recommended composition

```
reads, bulk, scheduled, CI ........ T1  rdt-cli      (headless, paginates, cheap)
submit / archive / inbox .......... T2  rdtx         (browser session, dry-run gated)
anything neither covers ........... T3  agent-browser (raw fallback)
```

Route by capability, not preference: T1 because it runs without a desktop, T2 because a real
session is what makes submission and media work, T3 because a 75-verb browser is a better
backstop than a half-written adapter.

## Honest limits of this eval

- **Coverage, not quality.** It proves each command returns plausible output; it does not score
  output usefulness, token cost, or agent success rate.
- **No skill eval.** Whether this installed skill's `SKILL.md` improves an agent's success versus no
  skill is still unmeasured — that needs with-skill vs baseline runs.
- **One account, one IP, one session.** Nothing here says how any of this behaves at volume, and
  it is not evidence about multi-account operation.
- Loose proof patterns in the harness were backstopped by an independent state re-read
  (`likes`/`saved`/`num_comments`/submission list), which is what actually confirms the writes.

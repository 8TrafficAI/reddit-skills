# rdtx — measured evidence

Everything here was observed directly on this machine on **2026-07-30**. No inference.

## The validated result

| artifact | id | verified how |
|---|---|---|
| post | `t3_EXAMPLEPOST` | read back: author `redacted-account`, title + body match |
| comment | `t1_EXAMPLECOMMENT` | read back: appears under the post, `num_comments: 1` |
| nested reply | `t1_EXAMPLEREPLY` | read back: nested one level under the comment |

Permalink withheld. Post and comment IDs above are placeholders — the real r/test artifacts
were authored by the operator's own account and the IDs are omitted so this repo does not link
an organisation to a personal Reddit identity. The r/aww IDs cited under *Media, as measured*
are third-party public posts and are unchanged, so those findings stay independently checkable.

`rdtx doctor` at time of writes:

```json
{ "ok": true, "cdp_reachable": true, "challenge_cleared": true,
  "logged_in": true, "username": "redacted-account", "modhash": true,
  "browser": "Chrome/150.0.7871.187", "headless_ua": false, "webdriver": false }
```

## Transport ladder, as measured

| tier | transport | result |
|---|---|---|
| T0 | anonymous plain HTTP → `.json` | **403** — HTML page returns 200 with the same UA |
| T1 | authenticated plain HTTP + fingerprint | not tested here (this is `rdt-cli`'s approach) |
| T2 | **same-origin fetch inside human-launched Chrome + CDP** | **works — this is rdtx** |

## The three findings that made it work

**1. `navigator.webdriver` is set at launch, not by attaching.**
Chrome for Testing launched by agent-browser → `webdriver: true`, persistent JS challenge.
Real Chrome launched with only `--remote-debugging-port` → `webdriver: false`, and attaching
over CDP afterwards does not set it. `--disable-blink-features=AutomationControlled` alone did
**not** clear the flag when the launcher added `--enable-automation`.

**2. "Prove your humanity" is transient, not a block.**
First load returned title `Reddit - Prove your humanity`, body ~240 bytes. After a ~6s wait and
one reload: title `Reddit - The heart of the internet`, body 13,383 bytes. It is a JS
proof-of-work that self-resolves. An earlier pass in this project concluded "Reddit blocks
CDP browsers" — that conclusion was wrong, caused by not waiting.

**3. `uh=` modhash is still live in 2026.**
`/api/me.json` returns a 50-character `modhash` for an authenticated session, and
`POST /api/submit` / `POST /api/comment` with `uh=<modhash>` both succeeded. This resolves the
open question flagged as highest-risk in `experiments/2026-07-30-reddit-cli-skill-research.md`.
Note the account also carries a `csrf_token` cookie, so Reddit appears to accept both schemes;
`uh=` is the one verified working.

## Session lifetime — why exported cookies rot

The cookie file at `creds/highlandevil-reddit-cookie.json` had:

| cookie | state at test time |
|---|---|
| `token_v2` | **EXPIRED** 32.6 h earlier |
| `reddit_session` | valid until 2027-01-15 |
| `loid` | valid until 2027-04-17 |

Injecting all 17 cookies produced a **200 but logged-out** state: Reddit minted a *fresh
anonymous* `token_v2` (len 1197) rather than re-authenticating from `reddit_session`. So
`reddit_session` alone cannot revive a dead `token_v2`.

What worked instead: copying the live Chrome `Default` profile's cookie store, whose `token_v2`
was still valid (+11.3 h). A live browser profile refreshes its own token; an exported file
cannot. **This is why the architecture is "attach to a real profile", not "replay a cookie
dump".**

Profile survey (auth cookies present, values never read):

| profile | reddit cookies | `token_v2` |
|---|---|---|
| `Default` | 17 | **VALID (+11.3 h)** |
| `Profile 2` | 10 | EXPIRED (−1218 h) |
| `Profile 3` | 8 | absent |
| Profiles 5/11/13/14 | 0 | — |

## Implementation notes earned the hard way

- Reddit wraps `window.fetch` with its own instrumentation. A fetch issued while the page is
  still settling throws a bare `TypeError: Failed to fetch`. `rdtx` injects a retrying `__rf`
  helper into every page eval to absorb this.
- `agent-browser cookies get` only reports non-httpOnly cookies for the current URL. It showed
  3 cookies while `state save` showed all 21 — do not use it to conclude injection failed.
- A comment write returns `things[0].data` with the id but not always a permalink, so verify by
  reading the parent thread rather than trusting the write response.

## Scope

Single account, the user's own. No multi-account, proxy-rotation, or fingerprint-spoofing
support — those target platform integrity detection and are outside what this tool does.

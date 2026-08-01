# The browser session model, and the evidence for it

Shared reference for every skill in this repo. All observations are from a live run on
**2026-07-30**; nothing here is inferred.

## Why attach instead of launch

| approach | `navigator.webdriver` | result |
|---|---|---|
| Chrome for Testing launched by an automation library | `true` | persistent JS challenge |
| Real Chrome launched with `--enable-automation` | `true` | "Prove your humanity" |
| **Real Chrome launched with only `--remote-debugging-port`, attached over CDP after** | **`false`** | **works** |

The automation flag is set **at launch**, not by attaching. `--disable-blink-features=AutomationControlled`
did **not** clear it when the launcher had already passed `--enable-automation`.

This is not evasion — it is the difference between driving a browser you started under automation
and acting inside a browser a human started and logged into, which is what a browser extension
also does.

## "Prove your humanity" is transient

Reddit serves a JS proof-of-work interstitial to cold sessions:

```
first load:        title "Reddit - Prove your humanity",  body ~240 bytes
after ~6s + reload: title "Reddit - The heart of the internet", body 13,383 bytes
```

It self-resolves. An earlier pass in this project concluded "Reddit blocks CDP browsers" purely
from not waiting — that conclusion was wrong. Poll through it before concluding anything.

## Exported cookie files rot; live profiles don't

Injecting a 17-cookie export produced a **200 but logged-out** state:

| cookie | state |
|---|---|
| `token_v2` | **expired** after ~1 day |
| `reddit_session` | valid for months |
| `loid` | valid for months |

`reddit_session` alone will **not** mint a fresh `token_v2` — Reddit issues an *anonymous* token
instead, which reads as a confusing logged-out 200. A live browser profile refreshes its own
token; a cookie dump cannot. Attach to a profile.

## CSRF: `uh=` modhash still works in 2026

`/api/me.json` returns a 50-character `modhash` for an authenticated session, and both
`/api/submit` and `/api/comment` accept it as `uh=`. The account also carries a `csrf_token`
cookie, so Reddit appears to accept both schemes; `uh=` is the one verified working.

Writes are issued as same-origin `fetch` **inside the page**, so Reddit's own cookies and CSRF
material are reused verbatim. There is no auth protocol to reimplement, and nothing to drift out
of sync when Reddit changes it.

## Implementation notes earned the hard way

- Reddit wraps `window.fetch`. A fetch issued while the page is still settling throws a bare
  `TypeError: Failed to fetch`; a retry wrapper absorbs it without masking real errors.
- `agent-browser cookies get` shows only non-httpOnly cookies for the current URL — it reported 3
  of 21. Use `state save` before concluding cookie injection failed.
- A comment write returns the new id but often `permalink: null`; verify by reading the parent.
- Reddit returns **HTTP 200 with an `errors` array** on a rejected submit. Check `json.errors`,
  not just the status.

## Setup

```bash
node scripts/rdtx.mjs launch    # Chrome, debug port, no automation flags
node scripts/rdtx.mjs login     # the human authenticates; rdtx never sees the password
node scripts/rdtx.mjs doctor    # cdp_reachable / challenge_cleared / logged_in, reported separately
```

## Scope

Single account — the operator's own. No multi-account, proxy-rotation, or fingerprint-spoofing
support. Those target platform integrity detection rather than making your own automation work,
and Reddit's terms prohibit them.

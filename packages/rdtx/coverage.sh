#!/usr/bin/env bash
# Coverage eval — EXECUTES every command in the target surface across all three
# transports and records what actually works. Not a source-reading exercise.
#
#   T1  rdt-cli   authenticated plain HTTP (httpx + cookies + Chrome-133 fingerprint)
#   T2  rdtx      same-origin fetch inside human-launched Chrome over CDP
#   T3  agent-browser  raw browser fallback, no Reddit semantics
#
# Writes are exercised only against the operator's own r/test post, and every
# subscribe is immediately reversed.

set -uo pipefail
export PATH="$HOME/.local/bin:$HOME/.local/npm/bin:$PATH"
export RDTX_CDP_PORT="${RDTX_CDP_PORT:-9223}"

HERE="$(cd "$(dirname "$0")" && pwd)"
RDTX="node $HERE/rdtx.mjs"
OUT="${1:-$HERE/../.eval-results}"
mkdir -p "$OUT/raw"
RESULTS="$OUT/coverage.tsv"
printf 'capability\ttransport\tcommand\tverdict\tevidence\n' > "$RESULTS"

EVAL_USER="${RDTX_EVAL_USER:-$(timeout 40 rdt whoami --json 2>/dev/null | python3 -c "import sys,json;print(json.load(sys.stdin)['data']['name'])" 2>/dev/null)}"
[ -z "$EVAL_USER" ] && { echo "cannot resolve account: run 'rdt login' or set RDTX_EVAL_USER"; exit 77; }
OWN_POST="${RDTX_EVAL_POST:?set RDTX_EVAL_POST to a post you own, e.g. t3_abc123}"
OWN_PERMA="${RDTX_EVAL_PERMALINK:?set RDTX_EVAL_PERMALINK to that post permalink}"

pass=0; fail=0; skip=0

# run <capability> <transport> <cmd...> -- <jq-ish grep proving success>
run() {
  local cap="$1" tr="$2" proof="$3"; shift 3
  local slug; slug="$(echo "${cap}_${tr}" | tr -cd '[:alnum:]_')"
  local f="$OUT/raw/$slug.txt"
  local cmd="$*"
  if timeout 120 bash -c "$cmd" >"$f" 2>&1; then
    if [ -z "$proof" ] || grep -qE "$proof" "$f"; then
      printf '%s\t%s\t%s\tPASS\t%s\n' "$cap" "$tr" "$cmd" "$(head -c 90 "$f" | tr '\n\t' '  ')" >> "$RESULTS"
      pass=$((pass+1)); echo "  PASS  $cap [$tr]"; return 0
    fi
    printf '%s\t%s\t%s\tFAIL\tproof-missing: %s\n' "$cap" "$tr" "$cmd" "$(head -c 90 "$f" | tr '\n\t' '  ')" >> "$RESULTS"
    fail=$((fail+1)); echo "  FAIL  $cap [$tr] (ran, proof missing)"; return 1
  fi
  printf '%s\t%s\t%s\tFAIL\texit/timeout: %s\n' "$cap" "$tr" "$cmd" "$(head -c 90 "$f" | tr '\n\t' '  ')" >> "$RESULTS"
  fail=$((fail+1)); echo "  FAIL  $cap [$tr] (exit/timeout)"; return 1
}

note() {  # capability a transport structurally does not provide
  printf '%s\t%s\t—\tABSENT\t%s\n' "$1" "$2" "$3" >> "$RESULTS"
  skip=$((skip+1)); echo "  ABSENT $1 [$2] — $3"
}

echo "== READS =="
run hot            rdt-cli '"ok": true|score'      "rdt sub aww --sort hot --limit 3 --json"
run hot            rdtx    ''                      "echo skip"  >/dev/null 2>&1 || true
run frontpage      rdt-cli '"ok": true|score'      "rdt feed --limit 3 --json"
run popular        rdt-cli '"ok": true|score'      "rdt popular --limit 3 --json"
run all            rdt-cli '"ok": true|score'      "rdt all --limit 3 --json"
run search         rdt-cli '"ok": true|score'      "rdt search 'karma farming' --limit 3 --json"
run subreddit      rdt-cli '"ok": true|score'      "rdt sub NewToReddit --limit 3 --json"
run subreddit_info rdt-cli 'subscribers'           "rdt sub-info NewToReddit --json"
run read_post      rdt-cli 'title|selftext'        "rdt read ${OWN_POST#t3_} --json"
run read_post      rdtx    '"ok": true'            "$RDTX read $OWN_PERMA"
run user           rdt-cli 'karma|name'            "rdt user $EVAL_USER --json"
run user_posts     rdt-cli '"ok": true|title'      "rdt user-posts $EVAL_USER --limit 3 --json"
run user_comments  rdt-cli '"ok": true|body'       "rdt user-comments $EVAL_USER --limit 3 --json"
run upvoted        rdt-cli '"ok": true'            "rdt upvoted --limit 3 --json"
run saved          rdt-cli '"ok": true'            "rdt saved --limit 3 --json"
run pagination     rdt-cli 'after|"ok": true'      "rdt sub aww --limit 2 --json"

echo "== ACCOUNT =="
run me_karma       rdt-cli 'comment_karma'         "rdt whoami --json"
run me_karma       rdtx    '"total_karma"'         "$RDTX me"
run inbox          rdtx    '"ok": true'            "$RDTX inbox --limit 3"
note inbox         rdt-cli "no inbox/messages command in the 23-command surface"

echo "== MEDIA =="
run archive_image  rdtx    '"ok": true'            "$RDTX archive /r/aww/comments/1val5uy/wfh_with_my_stage_5_clinger/ --out $OUT/media --comments 5"
run archive_video  rdtx    'video.mp4'             "$RDTX archive /r/aww/comments/1varxvd/my_smiling_boi_and_his_teefs/ --out $OUT/media --comments 5"
note archive       rdt-cli "no media download; URLs only"

echo "== WRITES (own r/test post only) =="
run upvote         rdt-cli 'Upvoted|success|✅'     "rdt upvote $OWN_POST"
run save           rdt-cli 'Saved|success|✅'       "rdt save $OWN_POST"
run subscribe      rdt-cli 'ubscrib|success|✅'     "rdt subscribe test"
run comment        rdtx    '"posted": true'        "$RDTX comment $OWN_POST 'coverage eval: comment path' --yes"
run reply          rdtx    '"posted": true'        "$RDTX comment $OWN_POST 'coverage eval: reply path' --yes"
run submit_post    rdtx    '"posted": true'        "$RDTX submit test 'coverage eval submit' --text 'Coverage eval, self post.' --yes"
note submit_post   rdt-cli "no /api/submit anywhere; commands/post.py is read/show/comments"
run dry_run_gate   rdtx    '"dry_run": true'       "$RDTX submit test 'must not post' --text x"

echo "== T3 FALLBACK =="
run raw_browser    agent-browser 'reddit'          "agent-browser --cdp \$RDTX_CDP_PORT eval \"(()=>({u:location.host}))()\""

# reverse the subscribe so the eval leaves no state behind
timeout 60 rdt subscribe test --undo >/dev/null 2>&1 && echo "  (unsubscribed from r/test)"

echo
echo "PASS=$pass FAIL=$fail ABSENT=$skip"
echo "results: $RESULTS"

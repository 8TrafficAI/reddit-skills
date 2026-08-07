#!/usr/bin/env bash
# Fan the canonical CLI and shared reference out into every skill directory.
#
# `npx skills add owner/repo@skill` copies ONE skill directory and nothing else, so a skill that
# reaches outside its own folder breaks at install time rather than in CI. Each skill therefore
# carries its own copy. This script generates those copies from the single source in packages/,
# and CI re-runs it to assert nothing drifted — so there is one file to edit, not three.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"

for d in "$ROOT"/skills/*/; do
  name="$(basename "$d")"
  mkdir -p "$d/scripts" "$d/references"
  cp "$HERE/rdtx.mjs"            "$d/scripts/rdtx.mjs"
  cp "$HERE/rdtx-contracts.mjs"  "$d/scripts/rdtx-contracts.mjs"
  cp "$HERE/scout-ranking.mjs"   "$d/scripts/scout-ranking.mjs"
  cp "$HERE/verify-synthetic.mjs" "$d/scripts/verify-synthetic.mjs"
  cp "$HERE/image-post.mjs"      "$d/scripts/image-post.mjs"
  cp "$HERE/cdp-upload.mjs"      "$d/scripts/cdp-upload.mjs"
  cp "$HERE/browser-session.md"  "$d/references/browser-session.md"
  chmod +x "$d/scripts/rdtx.mjs"
  chmod +x "$d/scripts/verify-synthetic.mjs"
  echo "  synced -> skills/$name"
done

# coverage.sh only makes sense where writes are exercised
cp "$HERE/coverage.sh" "$ROOT/skills/reddit-post/scripts/coverage.sh"
chmod +x "$ROOT/skills/reddit-post/scripts/coverage.sh"
echo "  synced -> skills/reddit-post/scripts/coverage.sh"

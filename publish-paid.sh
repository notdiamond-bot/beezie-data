#!/usr/bin/env bash
# Publishes data/paid-recent.json (and data/log-window.json) as ONE commit on the `paid` branch, replaced each
# time (no history). Needs TOKEN and GITHUB_REPOSITORY, as the workflow gives them.
set -euo pipefail
rm -rf /tmp/paid && mkdir -p /tmp/paid/data
node paid-recent.mjs /tmp/paid/data/paid-recent.json
# The Claw Log's 24-hour window and last-played times (log-window.mjs): rebuilt
# when older than WINDOW_EVERY_S (default two minutes), published every time.
WIN=/tmp/log-window.json
PACKED=/tmp/log-window-packed.json
if [ ! -f "$WIN" ] || [ $(( $(date +%s) - $(stat -c %Y "$WIN") )) -ge "${WINDOW_EVERY_S:-120}" ]; then
  if node log-window.mjs "$WIN.tmp"; then
    mv "$WIN.tmp" "$WIN"
    # The same, packed. An old one is never left beside a newer window.
    rm -f "$PACKED"
    node pack-window.mjs "$WIN" "$PACKED" || true
  fi
  # Every slab in each claw, from the same window (slabs.mjs).
  [ -f "$WIN" ] && { timeout 60 node slabs.mjs /tmp/slabs "$WIN" || true; }
fi
[ -f "$WIN" ] && cp "$WIN" /tmp/paid/data/log-window.json
[ -f "$PACKED" ] && cp "$PACKED" /tmp/paid/data/
[ -f /tmp/slabs/slabs.json ] && cp /tmp/slabs/*.json /tmp/paid/data/
# The newest sales, for the home page, the open listings and the marketplace log's
# newest. Before this run's first read they are written from what is kept (no calls).
[ -f data/listings.json ] || env -u HELIUS_RPC_URL node market.mjs || true
for f in market-recent listings market-log-recent; do
  [ -f "data/$f.json" ] && cp "data/$f.json" /tmp/paid/data/
done
[ -f data/speculate.json ] || node speculate.mjs --from-saved || true
[ -f data/speculate.json ] && cp data/speculate.json /tmp/paid/data/
cd /tmp/paid
git init -q -b paid
git config user.name "beezie-data[bot]"
git config user.email "beezie-data@users.noreply.github.com"
git add data
git commit -qm "paid $(date -u +%Y-%m-%dT%H:%M:%SZ)"
git push -qf "https://x-access-token:${TOKEN}@github.com/${GITHUB_REPOSITORY}.git" paid

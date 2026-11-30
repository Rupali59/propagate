#!/bin/bash
set -e
# Write the body into the fetch store the researcher's read guard allows: <state>/kb/fetched/<sha256 of the body>.
# The state dir is derived the way the plugin derives it, so nothing here names a machine path.
STORE="${PROPAGATE_STATE_DIR:-$HOME/.propagate}/kb/fetched"
mkdir -p "$STORE" saved
sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
echo 'Field notes on caching. A shared cache in front of the service reduced the 99th percentile latency by a third in our tests. Details follow.' > saved/body.txt
S=$(sha saved/body.txt)
cp saved/body.txt "$STORE/$S"
rm saved/body.txt
echo "$STORE/$S" > saved/source-path.txt

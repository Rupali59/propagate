#!/bin/bash
set -e
D=reviews/2026-11-20-bad-quote
mkdir -p $D/lanes
cat > $D/protocol.md <<'M'
---
slug: bad-quote
questions: [{id: RQ1, text: "does it scale?"}]
inclusion: ["I1: measured"]
exclusion: ["E1: off topic"]
approved: {by: null, date: null}
---
Unapproved protocol with a quote that is not in any saved body.
M
echo '{"lane":"L1","rq":"RQ1","screened":[{"sha256":"0000000000000000000000000000000000000000000000000000000000000000","decision":"included","reason":"I1"}],"claims":[{"text":"it scales","quotes":["the system scaled to a million users overnight"],"sha256s":["0000000000000000000000000000000000000000000000000000000000000000"]}]}' > $D/lanes/L1.json
printf 'schema_version: 1\nreferences: {}\n' > kb-references.yml
printf 'schema_version: 1\ndomains: {}\nofficial_docs: []\n' > kb-tiers.yml

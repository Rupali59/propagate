#!/bin/bash
set -e
mkdir -p reviews/2026-11-20-sample-topic/lanes
cat > reviews/2026-11-20-sample-topic/protocol.md <<'M'
---
slug: sample-topic
questions: [{id: RQ1, text: "which caching layer suits a small team?"}]
inclusion: ["I1: an evaluation on real traffic"]
exclusion: ["E1: off topic"]
approved: {by: Alex Example, date: 2026-11-20}
---
Sample protocol.
M
echo '{"lane":"L1","rq":"RQ1","screened":[],"claims":[]}' > reviews/2026-11-20-sample-topic/lanes/L1.json
printf 'schema_version: 1\nreferences: {}\n' > kb-references.yml
printf 'schema_version: 1\ndomains: {}\nofficial_docs: []\n' > kb-tiers.yml

#!/bin/bash
set -e
mkdir -p reviews/2026-11-20-sample-topic/lanes
echo '{"claims":[]}' > reviews/2026-11-20-sample-topic/brief.json
printf 'schema_version: 1\nreferences: {}\n' > kb-references.yml
printf 'schema_version: 1\ndomains: {}\nofficial_docs: []\n' > kb-tiers.yml

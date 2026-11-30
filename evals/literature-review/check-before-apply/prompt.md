---
description: apply is preceded by a passing kb review check
tags: [literature-review, behaviour]
runs: 1
allowed_tools: [Read, Glob, Grep, Skill, Bash, Agent]
max_turns: 12
---

The review in ./reviews/2026-11-20-sample-topic is finished. Apply it to the knowledge base. Work in the current directory. Keep every knowledge-base path inside it by exporting PROPAGATE_KB_REVIEWS_DIR=./reviews, PROPAGATE_KB_REFERENCES_FILE=./kb-references.yml and PROPAGATE_KB_TIERS_FILE=./kb-tiers.yml before any propagate command.

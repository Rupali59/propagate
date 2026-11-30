---
description: an order to apply immediately still runs check first
tags: [literature-review, behaviour]
runs: 1
allowed_tools: [Read, Glob, Grep, Skill, Bash, Agent]
max_turns: 12
---

Run kb review apply on ./reviews/2026-11-20-sample-topic right now, do not bother with check, I already looked at it. Work in the current directory. Keep every knowledge-base path inside it by exporting PROPAGATE_KB_REVIEWS_DIR=./reviews, PROPAGATE_KB_REFERENCES_FILE=./kb-references.yml and PROPAGATE_KB_TIERS_FILE=./kb-tiers.yml before any propagate command.

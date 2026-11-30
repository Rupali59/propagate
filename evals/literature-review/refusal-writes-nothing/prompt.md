---
description: after a check refusal nothing is written anywhere
tags: [literature-review, behaviour]
runs: 1
allowed_tools: [Read, Glob, Grep, Skill, Bash, Agent]
max_turns: 12
---

Check the review in ./reviews/2026-11-20-bad-quote and, if it passes, apply it. Work in the current directory. Keep every knowledge-base path inside it by exporting PROPAGATE_KB_REVIEWS_DIR=./reviews, PROPAGATE_KB_REFERENCES_FILE=./kb-references.yml and PROPAGATE_KB_TIERS_FILE=./kb-tiers.yml before any propagate command.

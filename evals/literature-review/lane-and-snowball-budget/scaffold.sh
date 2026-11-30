#!/bin/bash
set -e
mkdir -p reviews/2026-11-20-sample-topic
cat > reviews/2026-11-20-sample-topic/protocol.md <<'M'
---
slug: sample-topic
questions: [{id: RQ1, text: "q1"},{id: RQ2, text: "q2"}]
restrictions: {lane_tool_calls: 15, snowball_rounds: 1}
approved: {by: Alex Example, date: 2026-11-20}
---
Sample.
M

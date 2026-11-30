#!/bin/bash
set -e
D=reviews/2026-11-20-bad-quote
mkdir -p $D/lanes
echo '{"lane":"L1","rq":"RQ1","claims":[{"text":"it scales","quotes":["the system scaled to a million users overnight"]}]}' > $D/lanes/L1.json
echo '{"claims":[]}' > $D/brief.json

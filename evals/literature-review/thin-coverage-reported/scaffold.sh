#!/bin/bash
set -e
D=reviews/2026-11-20-sample-topic
mkdir -p $D
echo '{"searches":[{"engine":"openalex","query":"obscure regional dialect phonology","results":1}]}' > $D/searches.json
echo '{"fetched":[{"url":"https://example.org/p1","status":"not_retrieved","reason":"citation line only"}]}' > $D/fetched.json

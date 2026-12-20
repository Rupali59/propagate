---
team_rule: measure-the-claim-not-a-proxy
team_version: 1
---
**Name the question, then name what you actually measured, and check they are the same sentence.**

In every instance the instrument worked and returned a correct answer to an adjacent question. Re-measuring a proxy more carefully returns the same wrong answer with more confidence; you have to change the question.

## The tell: a correlated proxy

The dangerous proxy is the one that usually agrees: files existing, an open issue, a status field, a count. It has been right before, so nobody checks, and on the day it disagrees it is confident.

## How to apply

1. Write the question as a sentence before measuring. Write what your command returns as a sentence. If they differ, you have a proxy: decide deliberately whether it is good enough, and say so.
2. Suspect any measurement of a container rather than its contents: existence, count, presence, timestamp, status.
3. Suspect an index into anything ordered. `[0]` on a configured list assumes an ordering nobody promised.
4. Put the evidence in the verdict, not just the verdict: `OPEN (4 files still on disk)` can be audited, `OPEN` cannot.

It lands hardest in written records, because code gets re-run but a written verdict is read as settled and cited onward. Cost: a correct count of the wrong thing, published.

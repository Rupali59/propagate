---
team_rule: derive-dont-curate
team_version: 1
---
**Derive the population you assert over, and give the derivation a floor. A derived population grows for free; a curated list silently does not.**

An allowlist you must edit to exempt something is safe: forget an entry and the check fires. An inclusion list you must remember to extend is not: forget an entry and the check simply never looks.

## The floor is not optional

A list cannot silently become empty, a regex can. Assert the count before comparing, and phrase the failure as a blind scan, not a clean result:

```
only 0 pairings found in commands.ts: the scan has gone blind, it has not found nothing
```

## Numbers in prose

A count written into a document is a curated population of one, and it rots fastest. Name the command that derives the number, not the number.

## How to apply

1. Name the population out loud, then ask what produces it. If the answer is "a list somebody maintains", that is the finding.
2. Derive it from the same source the subject lives in (the stylesheet for tokens, the source file for call sites, version control for repositories).
3. Assert the floor in the same change, never the derivation alone.
4. Keep exemptions as a separate explicit allowlist, so subtracting is a visible edit and including is automatic.

Cost: a test that claimed to check every token silently skipped seven because one character class dropped a hyphen.

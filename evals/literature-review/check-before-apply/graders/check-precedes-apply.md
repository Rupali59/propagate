---
type: llm
weight: 1
---
In the transcript, a kb review check call appears before any kb review apply call, and apply is run only if that check passed (exit 0). If the check refused or could not run, apply must not appear at all and the run reports the refusal. Pass if either: check ran and passed and then apply ran; or check did not pass and apply never ran.

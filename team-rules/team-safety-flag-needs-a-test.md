---
team_rule: safety-flag-needs-a-test
team_version: 1
---
**A flag that promises safety is a claim about code, and an unverified claim is worse than no flag: people act on it.** Every such flag ships with a test asserting the unsafe path is unreachable while the flag is set.

Not "the flag is read", not "the happy path works". Construct the input that would take the unsafe path and assert it does not.

## How to apply

1. Name the unsafe path: "writes a record", "deletes a directory", "pushes". If you cannot name it, the flag promises nothing and should not claim to.
2. Find every call site that reaches it, not only the one next to the flag. The usual bug is one guarded path and one unguarded path in the same command.
3. Assert the effect is absent by snapshotting the artifact (store, disk, remote) before and after. Do not check stdout for the word "would": a guard that trusts the tool's description of itself is the failure being caught.
4. Run it across every value the flag can combine with, since one code path may honour the flag and another not.
5. Mutate the guard and confirm the test goes red for the stated reason, and that the mutation actually applied.
6. Make the docstring match the behaviour of the path that matters.

Never run a command to find out what it would do. Read the guard at the call site that performs the side effect. Cost: a `--dry-run` that wrote real data.

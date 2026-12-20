---
team_rule: discernment-checks
team_version: 1
---
Evaluating output, whether yours, an agent's or a tool's, is a skill with rules.

## 1. A check that cannot fail is worse than no check

It reports success, where a missing check at least leaves a visible hole. Every check ships with the input that makes it fail, and you construct that input before shipping. When you build a check, mutate the code under test and confirm the check goes red for the stated reason.

## 4. Verify the instrument before believing a surprising number

Every instrument answers a narrower or wider question than the one asked, and the answer is plausible. When a number surprises you, suspect the ruler first and re-measure a different way before reporting it. A count that changes under a second method was never a finding. Also: `cmd | head; echo $?` reads `head`'s exit status, not `cmd`'s.

## 5. Compare like with like

Do not compare declarations against expanded results (declared paths against glob-expanded files). State what your measurement is over, and check it is the same thing the claim is about (see `team-measure-the-claim-not-a-proxy.md`).

## 6. A reader that cannot report failure invents an answer

Zero rows and "I did not understand the input" must be different outputs. A parser that returns an empty list for a shape it does not recognise reports absence, and absence gets acted on. Feed every reader a shape it should not recognise and confirm it says so rather than returning zero. A table layout is not a contract; a structured output format is.

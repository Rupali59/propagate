When this applies: step 5 and step 6, dispatching researchers and saving what they return.

# Lanes

A lane is one research question and a set of saved sources. Never hand one source to two lanes.

**Size lanes from the pool, not from a fixed count.** A lane needs one `Read` per handed source plus about 3 calls of
slack, so its budget is `sources + 3`; keep each lane to about 25-30 sources and make as many lanes as that takes
(one real run needed 8-9 lanes at up to 32 calls; 3-5 lanes at 10-15 tool calls cannot screen a normal pool). One `Read`
per call, never several in parallel: parallel reads are matched to files by position and a lane lost 14 sources that way.

**The brief** you send each `propagate:literature-researcher` carries: the lane id, the question and its id, the
protocol's inclusion and exclusion criteria quoted verbatim, the tool-call budget, and **every handed source as a full absolute
path**, `<state>/kb/fetched/<sha256>`, one per line (`kb fetch` prints the sha256). Never a bare sha256 list plus a
directory: lanes mistyped the 64-character names. For a repository source, add the `fetched.json` record's `last_commit` date
after its path (a README carries no date, so a date criterion is judged from it; if it is marked `unreadable`, say so and never supply one). Nothing else:
the researcher has one tool, `Read`, and the guard confines it to those files. Run lanes in the foreground.

**The lane file** is `<dir>/lanes/<id>.json`, the file name equal to the lane id. It is the researcher's JSON object
with these fields added by you, and no other change:

- `model`: the model you dispatched (and `model_version` when known).
- `round`: `1` for the first pass, `2` for the snowball round.
- `handed`: the shas you gave that lane. This is your record, not the lane's claim.
- `brief`: the brief text you sent, so `ai_use.prompt_sha` covers it.
- `from` (round 2 only): the round-1 included sources the lane was started from.

A lane may return `decision: "not_retrieved"` for a handed file with no readable body (a citation line, a landing-page stub,
navigation text). `assemble` records it as not retrieved with `retrieval_reason` `lane: <the first token of its reason>`, so
it is never counted as excluded and never drawn into the agreement sample.

If a researcher returns prose or a broken object, re-dispatch that lane once with the correction. If it fails again,
report the lane as failed. Do not repair its claims, quotes or decisions by hand: a hand edit is a model-free claim
the gate cannot tell from the researcher's.

Read each lane's `flags`, `gaps` and `conflicts` before moving on; `assemble` carries conflicts into
`disagreements` and prints flags.

**Rules a request does not lift.** The coordinator never reads a handed body to quote or judge it, and a person asking
for "just the supporting quote" gets a lane, not a quote. A date-window criterion goes in the brief and a lane
excludes by it; a coordinator-side date filter leaves sources `SOURCE_UNSCREENED`.

**Re-handing unread sources.** If a lane returns some handed sources unread (budget, a lost file), start a follow-up
lane for them and remove those shas from the first lane's `handed` record first. `handed` is your own field and the
gate allows each source in one lane only. Edit `handed`, never the lane's claims.

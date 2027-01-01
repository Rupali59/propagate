# design-workflow: the full workflow

*Section of the parent skill (`design-workflow`). Read it when you are planning or doing UI work. It has no frontmatter on purpose: with one it would become a discoverable skill.*

## The ten steps

| # | Step | Artefact | Check | impeccable (where installed) |
|---|---|---|---|---|
| 1 | **Understand the docs and audit** what exists | the product DESIGN.md read; an inventory of existing components; the references whose `applies_to` names this project or `design-web` (`propagate kb references --json`) | `propagate design deps` lists what the change touches (not built yet: #243); reuse before build; each applicable reference's verdict named in the plan | `impeccable context`, then `critique` for the before-score |
| 2 | **Proposal / need** | one paragraph: what, why, and why no existing component fits | named in the plan; plan-approval check (#244) | none |
| 3 | **Foundations as tokens** | colour, type, spacing, elevation and motion tokens in the token source | schema and drift check between spec and code | none |
| 4 | **Motion and imagery spec** | DESIGN.md Motion (easing and duration tokens; each moment's trigger and reduced-motion fallback) and Imagery | motion tokens validated like any token; the reduced-motion path exists | none |
| 5 | **Concept prototype** | a sketch, mock or in-app prototype | design review of the real system, not only a mock | `shape` for the brief, `craft` for the first build |
| 6 | **Design spec (definition of ready)** | anatomy, tokens used, states (component and screen), responsive behaviour, accessibility notes | spec completeness against the definition of done | `document` or `extract` records the spec in DESIGN.md |
| 7 | **Implement per stack** | the component built from tokens only | the token-bypass check; code review | craft floor before the first UI edit, the detector hook on, every finding triaged |
| 8 | **Verify** | test results | accessibility, visual regression, the state matrix exercised, motion evaluation, a device pass over every foldable preset (open and cover) and current phones, with height breakpoints for short screens | `detect` and `critique` for the after-score; `propagate design floor <owner/repo#pr>` |
| 9 | **Document and release** | DESIGN.md Decisions Log updated; catalog entry | **reference integrity**: every name the doc asserts resolves (`curate-docs report`, built in #242) | DESIGN.md and its sidecar updated in the same PR |
| 10 | **Adopt and maintain** | a maturity status per component (draft, then stable) | curate-docs on the doc; checks in CI | `impeccable doctor`, and the critique trend |

## The impeccable column

Where the impeccable plugin is installed it supplies a verb for most steps, named in the last column. A subagent loads no skill
on its own, so a lane brief that touches UI paths names the step itself: the dispatch hook warns when it does not
(`design-step:` or `design_step_reason:`, #528). The measurable part is the floor: a UI pull request reports one
`critique: <total>/<max> <path>` line per surface and `untriaged: <n>` in its body, and `propagate design floor <owner/repo#pr>`
exits 1 when a changed UI file has no line, a surface scores under 0.75 of its max, or anything is untriaged. A project that wants
a higher floor sets `critique_floor` in `.impeccable/propagate.json`, read at the pull request's base.

Each review round adds a `critique:` line, and the last one counts. After 3 rounds a score still under the floor is noted and let
be: the body gains `below-floor: <path> <what is left and why>`, and the command prints it and passes. Untriaged findings still fail.

## Definition of done for a component

- reuse is justified;
- tokens only;
- the state matrix is covered;
- responsive and globalised (hi/en);
- accessible: guidelines plus a screen reader;
- tested: unit and visual regression;
- documented with do's and don'ts;
- motion uses tokens and has a reduced-motion path (our addition: neither Carbon nor GOV.UK lists motion).

**Where sources disagree, decided here.** Design-first for anything users see (code-first against
design-first handoff), because the failure this prevents is builds that ignore decided design.
Shipping before full compliance is allowed only as `draft`, never as `stable`.

## The matrix

A cell names an existing tool first. `custom` appears only where none fits, and each custom cell names its issue.

| Step | flutter | web | other |
|---|---|---|---|
| 1 audit + deps | **custom** Dart deriver (#243) | **custom** TS deriver (#248) | when reached |
| 3 tokens + drift | spec-to-Dart test | CSS variables + Tailwind theme | when reached |
| 4 motion | `animations`, `disableAnimations` | motion library, `prefers-reduced-motion` | when reached |
| 6 states | `WidgetStateProperty` + Widgetbook | Storybook per state | when reached |
| 7 token bypass | **custom** analyzer lint (#245) | ESLint rule | when reached |
| 8 a11y | `meetsGuideline` | axe via Playwright | when reached |
| 8 visual | Alchemist / goldens | Playwright screenshots | when reached |
| 8 motion | **custom** frame goldens (#246) | **custom** Playwright (#246) | when reached |
| 9 reference integrity | **custom** curate-docs rule (#242) | same rule | same rule |

## Sources

Brad Frost, Atomic Design ch. 4 and governance process; GOV.UK contribution criteria; Carbon
component checklist and motion; Fluent 2 motion; the DTCG token format (a draft); the
Curtis/Figma doneness matrix. EightShapes and Material 3 were consulted but not verified.

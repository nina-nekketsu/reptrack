# Set-row safety and weight-specific best

## Goal
Reduce accidental deletion and show useful rep history at the selected weight.

## Baseline
GitHub main and deployed build match 4c0f676473c62a457832f4e9f87a9519a05c41d9. Fresh checkout; prior dirty checkout untouched.

## Must-haves
- Delete × moves to far right, separated from completion control, all widths; 44px touch targets, no overflow at 320/390px.
- Above existing all-time Best, display most saved reps at each row current weight for same exercise/logical set slot, using existing comparison history exclusions. Update when weight changes. Clear empty state; suppress for warmups/dropset children consistently with existing Best.
- Preserve all-time Best, set completion, deletion disabled-state and logging semantics.
- Minimal compatible edits, no schema, no dependencies or unrelated refactors.

## Tasks
- [x] Opus 5.6 A: controls relocation, CSS, layout test. Own controls JSX only and CSS.
- [x] Opus 5.6 B: historical rep metric, focused tests. Own helper logic, Best rendering, utils, metric tests. Coordinate adjacent JSX via targeted patches.
- [x] Independent diff review: Astra 6.3 unavailable (model not found), done by Astra 6 on 2026-12-26: SHIP, no findings.
- [x] Parent checks tests/lint/build and records verification. No publishing or deployment requested.

## Decision
Interpret image as × at far right of row and weight-specific reps in orange region above all-time Best. Match established logical-set history semantics, not unrelated set slots.

## Verification (2026-12-23)
- Combined diff: 421/421 tests, lint clean, build OK, PRD static contracts PASS, git diff --check clean.
- Mobile QA (temp copy /tmp/rtqa.final.Ar94): all sizes pass except 320x568 touchTargets (pre-existing 27.6px reps/weight inputs; also fails on 4c0f676). Screenshot at 320: no clipping, x far right, history wraps.
- Published 2026-12-26 on Lloyd's instruction.

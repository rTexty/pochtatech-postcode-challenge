# Design decisions — Баланс reconstruction

## References
EnergyCAP «Watts reports» (Walnut-hosted demo, 24 captured screens, decomposed DOM+JSON) — authoritative functional and visual reference. Product truth, backend and business rules preserved.

## Direction (Stage 1, design-taste-frontend)
Operate-mode enterprise product. Character: exact, calm, documentary — registry ledger. Synthesized from two independent agent analyses:
- Copy from Watts: one dark surface (rail), white-pill active nav inversion, chat-left/report-right split, structured AI answers (method + bold facts line), input-as-one-document-control with provenance caption, hairline table discipline, progressive toolbar, cancellable thinking state, one-click clarification echoing its label.
- Our own: paper-warm neutrals (#FAFAF7, hairline #E3E1D8, ink #171A21), ink-navy rail #141B26 (not EnergyCAP teal), stamp-pad blue #1D4FBE reserved for interaction and lead data series, seal red #B42318 only for deviations/negatives, monospace as documentary voice for numerics and requisites (ledger signature: срез · реестр · строки), double-rule under report head.
- Two radii (5px controls / 8px panels), one shadow, depth by hairlines and surface steps. No violet anywhere including disabled states (solid gray instead of opacity fade).

## Key interaction decisions (Stage 2, emil-design-eng)
- No modal: the empty builder state IS the intro (Watts model; also craft-floor modal rule).
- Enter states via transition + @starting-style (interruptible), never keyframe scale(0); press feedback scale(.97)/160ms; strong ease-out cubic-bezier(.23,1,.32,1); spinner sped to .6s for perceived performance.
- Chart columns rise once from baseline (state explanation), uniform accent; negatives seal red.
- Save gives inline green flash confirmation, no toast.
- Honest refinement narratives: claim only changes that survived access rules (difference column is not claimed when the role cannot see costs — it is dropped with explanation instead).
- Server-persisted saved reports per user.

## Stage 3 (Impeccable: critique/harden/adapt/polish)
- Craft-floor ban applied: kicker above heading removed.
- Hardening: comma-decimal normalization for Russian input; failed loads no longer masquerade as empty states; error recovery restores the prompt; cancel restores question into input and marks transcript; CSV export respects visible sort; aria-sort on headers.
- Adapt: mobile hides decorative search, 16px inputs (iOS zoom), full-width starter chips, caption compaction.
- Browser surfaces: caret color, selection tint, styled scrollbars, underline offset, tabular numerics.
- Evidence upload: labeled Russian file picker replacing native English input.

## Known limitations
- Case-action evidence picker still requires free-typed IDs (needs upload-and-pick UI); reading correction/supersede flow not built; saved reports restore reruns deterministically rather than snapshotting transcript; topbar search/notify are reference chrome without backend; mobile keeps a slim rail rather than bottom navigation; clickable table rows in network/case lists lack full keyboard activation.

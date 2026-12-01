# T3 product design engineering

Product: postal membership ecosystem. Owner: current direct agent. Scope: `ecosystem/`, evidence and comparison gallery only; preserve production implementation and A/B/C.

## Plan and acceptance

1. Capture the current marketing, consumer, corporate and economic screens.
2. Design-taste: preserve marketing; create a consumer hierarchy around membership and current tasks; build dense operational registries with contextual detail and a segment-level economic ledger.
3. Emil: refine navigation continuity, dialogs, state transitions and responsive interaction.
4. Impeccable: read the installed procedures, critique, audit accessibility, adapt, harden and polish. Capture each stage without overwriting.
5. Verify one complete consumer purchase/use/lifecycle journey, multiple-return queue/interception/invoice journey and administrator unit-to-portfolio calculation. Test financial invariants and role restrictions; do not repeat unrelated A/B/C checks.

## Design systems

- Marketing: existing Golos editorial typography, blue/paper compositions and postal photography remain.
- Consumer: 28–32px page titles, 16px body, 44px touch targets, quiet white surfaces, contextual membership summary, four persistent destinations. Photography is secondary to today's task.
- Operations: 24px page titles, 13–14px table copy, 36–40px desktop controls, persistent workspace/location, explicit queues and financial columns. Return evidence belongs in the inspector.

The installed taste skill is applied to hierarchy, alignment, proportion and visual specificity. Random palette/hero dealing, full-screen marketing sections and decorative motion are not applicable to the owner's preserved brand and dense operational brief.

## Commercial boundaries

Retain the reconciled model in `REALIGNMENT.md`. 29/149 ₽ are recurring monthly scenarios; 79 ₽ is a one-time package; 30 ₽ is a one-time early-use charge. Ordinary postal service remains separately metered. Existing backend contracts are unchanged and are not connected to this local prototype. Expanded registries use explicitly synthetic fixtures; actions do not imply production integrations.

## Emil interaction review

| Before | After | Why |
|---|---|---|
| Queue filters and selection reset after opening finance | View state survives navigation; record links select the corresponding item | Preserve the operator's context |
| Mobile inspector followed ten table rows | Native modal sheet with focus trap, Escape, body scroll lock and focus restoration | Keep the selected operation immediately accessible |
| Mobile header inherited a two-row marketing wrap | Brand and workspace switch stay on one row | Recover vertical space for tasks |
| Plan and cancellation actions had no review step | Explicit confirmation and next-period change summary | Make cost and timing clear before action |
| Product controls inherited generic motion | 130ms press feedback; 180–240ms occasional dialogs; keyboard and reduced-motion changes immediate | Respond without delaying repeated operational actions |

Stage 01 was visually inspected at 1440×1000 and 390×844. The first capture attempt hit an import basename collision on a case-insensitive filesystem before producing any image; the fixture module was renamed to `operations-data.ts` and the empty checkpoint was retried. No captured image was overwritten.

## Delivered screens and journeys

| Workspace | Screens | Demonstrable journey |
|---|---|---|
| Consumer | Home, services, family, postcard, C2C, calculator, membership | Compare recurring and one-time costs → explicit test checkout → benefit reservation/cancellation/print → usage history → next-period plan change, pause or cancellation |
| Business | Overview, return queues, shipments, collections, invoices, team | Search a return → inspect → merchant acceptance → eligibility gates → local interception or warehouse fallback → itemized charge → invoice reconciliation and CSV |
| Administration | Portfolio ledger, demand/events, readiness | Select a segment → inspect unit economics → reconcile aggregate totals → change assumptions → expose a loss → export the model |

The return queue has 10 synthetic records across three locations; the shipment registry has eight batches. Return decisions and billing are independent per item. The selected return, query, sort and queue survive navigation. Invoice detail links back to its source return. Owner, finance and dispatch views have explicit restrictions; dispatch sees its assigned location and no company financial activity log.

Membership shows current entitlement, consumed/reserved benefits, separate service costs, paid amounts, renewal and lifecycle controls. Actual savings intentionally read “Нет данных”: a scenario alternative is not an observed saving. C2C and postcard drafts survive in-app navigation; changing the deal invalidates buyer approval and prepared output. Full reload resets the local session.

## Impeccable critique, audit and polish

Installed skills used in order:

1. `/Users/rtexty/.agents/skills/design-taste-frontend/SKILL.md` — 2.5.1; proportions, hierarchy and the three surface-specific systems.
2. `/Users/rtexty/.agents/skills/emil-design-eng/SKILL.md` — navigation continuity, native dialog behavior and restrained transitions.
3. `/Users/rtexty/.agents/skills/impeccable/SKILL.md` — 4.11.1. The installed directory was inventoried; applicable `reference/` procedures read included critique/rubric, audit, adapt, harden, polish, craft-floor, operate/mode-operate, layout, typeset, component-review and hooks. New-brand discovery and native-app procedures were not substituted for this scoped web refinement.

The visual critique stayed in one context under the owner's direct-agent rule; it is not presented as an independent two-director design review. Existing code review findings were resolved: scoped activity logs, initial record deep links, pending-plan cancellation, unsaved inspection gates and mobile focus restoration.

- **Critique / operate:** consumer tasks and membership have separate hierarchy; operators get a queue and contextual inspector instead of a hero. An exact return photo is small supporting evidence, not decoration.
- **Audit:** native buttons, labeled inputs, semantic table headers, visible focus, dialog names and Escape behavior. Model and state status use text as well as color. No claim of a complete WCAG or screen-reader certification.
- **Adapt:** mobile consumer navigation is fixed at the bottom with safe-area padding. Operational navigation becomes horizontal; record details use a modal sheet. The mobile header's inherited grid was replaced with a compact flex layout. Dense financial columns retain horizontal scrolling instead of collapsing their comparison structure.
- **Harden:** empty search with reset; honest unavailable archive; blocked dispute/capacity/rights/new-order states; read-only roles; immutable per-record billing with duplicate protection; reduced-motion and keyboard overrides; unchanged money semantics.
- **Polish:** table and secondary text enlarged, header spacing corrected, no extra decorative cards or new palette. Final screenshots were visually inspected, including mobile membership, return detail, invoice evidence and the portfolio ledger.

The source detector returned no findings for `ecosystem/`. Four earlier hook findings were retained as narrow documented exceptions through `impeccable hooks ignore-value`: `side-tab` only in the preserved B concept stylesheet, and `border-accent-on-rounded` only in the downloaded official-site reference CSS. Neither stylesheet styles the new ecosystem. The gallery's initial missing image sources were fixed, not ignored.

## Financial traceability

The preserved base scenario has 1,000 accounts: 450 Start, 350 Family, 120 HR pools and 80 Business. Revenue 826,229.33 ₽ minus variable cost 245,930 ₽ gives contribution 580,299.33 ₽; after fixed cost 180,000 ₽ and churn replacement acquisition 4,500 ₽, the modeled result is 395,799.33 ₽. These are scenario outputs, not observed revenue.

The ledger exposes price/check, count, revenue, variable cost, contribution, CAC and churn for every segment. Start/Family net revenue divides the gross price by 1.2 and deducts 2% acquiring under the source assumptions. Business 6,965 ₽ is an average monthly service check, **not** its membership price. Ordinary postal revenue, 79 ₽ one-time packages and 30 ₽ early activations are excluded from recurring portfolio revenue. The optional incremental-postage contribution is separately labeled and off by default.

CAC and churn remain common stress controls from the preceding interactive model. This is explicitly disclosed; it does not reproduce the research document's segment/channel-specific assumptions. Changing those values silently would alter the preserved model.

## Evidence and verification

- [Four-stage comparison gallery](http://127.0.0.1:4313/comparison/product.html): equivalent screen/viewport pairs, original PNG links and preserved checkpoints `00-before`, `01-taste`, `02-interaction`, `03-polish`.
- `screenshots/product/journeys/verification.json`: one completed browser run covering consumer, corporate and administrator journeys, including failure paths and CSV downloads; 11 journey screenshots, zero uncaught browser errors.
- `screenshots/product/details/`: gallery, full economic ledger and unit-to-portfolio bridge; separate gallery/combined-visit checks.
- 13 focused model tests passed. The implementation source hash check passed against the preserved baseline. TypeScript passed. The final production build includes all prototype entries and evidence.
- Chromium 158.0.8127.18 through Playwright, desktop 1440×1000, mobile 390×844, plus 320, 768, 1024 and 1920 widths. No document overflow in the checked views. Mobile tap was synthesized with touch emulation; it was not a physical-device test.

## Remaining limitations

- The product is a functioning local frontend demonstration. Real billing, renewals, identity/authorization, postal tracking, C2C legal protection, printing, merchant refunds, routing and EDI remain external integration work. Role switching demonstrates UI/model policy, not server authentication.
- Registries show credible multi-record interaction, but server pagination, bulk actions, live updates and large-volume performance are not implemented. Collections use one actionable fixture slot at North; other locations explicitly disclose the missing schedule. November invoices are unavailable rather than fabricated.
- The mobile subscription screen is still long; renewal controls require scrolling. Wide economic tables are best used on desktop. Keyboard access was checked in Chromium, but VoiceOver, Safari, Firefox, physical phones and slow-device performance were not certified.
- HR revenue, local-route savings, additional-postage contribution, CAC and churn are hypotheses. Plan-change contract details and the 79 ₽ package still require product/commercial approval. Their readiness boundaries remain visible.

Run from this directory with `npm run dev`; open `/ecosystem/`. `npm run build` and `npm run preview` serve the packaged result at port 4314. No external publication was performed.

# T3 product realignment

## Decision and scope

Build one complete ecosystem prototype in `ecosystem/`. Keep A/B/C and `../implementation/` intact. Reuse the verified postal identity: Golos, official wordmark, #1928DC, cream paper, strong editorial composition. All operations use local synthetic fixtures. No backend contracts change.

## Authority and contradictions

| Level | Actual source | Interpretation |
|---|---|---|
| Organizer requirements | `../CASE.md`, `../REQUIREMENTS.md`; original kickoff slides `../pitch/slaidy/track3-*.png`; `../../../inputs/datasets/T3/Koncept_Pochta_Premium_spravochnye_materialy.pdf` | Business justification 30%, customer value/journey 20%, corporate product 20%, working prototype 15%, presentation artifacts 15%. Calculator, simulated purchase, lifecycle, benefits, corporate roles/invoices and economic sensitivity are mandatory. |
| Earlier adjudicated product | `../../../reviews/fable/G5/T3_ADJUDICATION.md`, `../architecture/{FINAL_PRODUCT_SPEC,API_CONTRACT,BUSINESS_RULES}.md` | Home 29/month; corporate 900 + 450 per additional location; metered service separate. Dated eligibility, capacity, independent consent, integer money and a calculator that can decline remain useful invariants. |
| Expanded portfolio proposal | `/Users/rtexty/orca/workspaces/source/postcode-innovation-20261129/research/product-portfolio-63/specs/T3-Почта-Премиум.md`, `T3-Экономика.md` | P1–P12 add gift payer/recipient separation, postcards, physical choice, local returns and budgets. The source says “Решение на согласование”; its numerical examples are assumptions, not approvals or measured outcomes. |
| New commercial direction | `/Users/rtexty/Documents/Projects/Programming/pochtatech/postcode-breakthrough/{T3_BREAKTHROUGH_FEATURES,POSTCODE_BREAKTHROUGH_DECISIONS}.md` | Free / 79 once / 29 Start / 149 Family; Start accrues 1/3 physical service per paid month; early activation +30; business changes to 2900 + 900/additional site, grading 45, interception 190, conditional flexibility credit 120. |
| Latest experience direction | `/Users/rtexty/Documents/Projects/Programming/pochtatech/{T3_DIGITAL_PRODUCT_VISION,POSTCODE_DIGITAL_KILLER_FEATURES}.md` | Explicitly calls the new commercial architecture approved, but no owner sign-off artifact was located. Implement as the latest **versioned demonstration scenario**, not a live offer; do not silently overwrite the working 29 / 900+450 contract. |
| Current code | `../implementation/src/{server,quotes,operations,model,portal-scopes}.js` and `../implementation/INTERFACE.md` | Working local transactional prototype: quotes, checkout, lifecycle, benefit claims/redemption, family tracking, corporate windows/roles/returns/invoices, CSV, model and demand funnel. New C2C, postcards, 1/3 accrual and local interception are not present in these current contracts. Historical “175 tests” is not a verification claim for this checkout. |

Material conflicts kept visible: (1) 29 monthly storage pack versus 29 Start quarterly physical entitlement; (2) corporate 900+450 versus 2900+900; (3) old, portfolio and breakthrough profit tables use different mixes, costs and counterfactuals and cannot be combined; (4) “profitable under any cancellation”, legal compliance, queue/arrival guarantees and nationwide availability are stronger claims than supplied evidence supports. New tariff prices are labelled scenario conditions. Metered postage, hypothetical comparisons and confirmed service use are separate.

The business calculator can switch between working and new scenario fees. The consumer calculator uses dated services with editable comparable outside-option costs; it never prices free tracking or a merchant-paid return as subscription savings. It can recommend no subscription. Time value is never silently added to cash savings. The admin model is an explicit editable hypothesis, with partner funding zero and incremental order contribution separated.

## Screen and journey inventory

| Space / screens | Focused complete journey | Judging contribution |
|---|---|---|
| Public / ecosystem landing, plans, calculator, test signup | Choose household or company → understand ordinary free alternative → calculate → review conditions → simulate purchase | Business + value + functionality |
| Personal / Today, visit planner | Two eligible tasks at one branch → choose tasks → save one visit; no unsupported ETA, official pass or queue promise | Value + functionality |
| Family / people, assignments, postcard atelier | Quiet month → family date → write postcard → approve proof → reserve benefit → simulate production; consent revocation blocks assignments; COD rejected | Value + recurrence |
| Services / C2C studio, packaging | Describe item → inventory draft → simulated buyer acknowledgment → weight exception or prepared handover; actual verification remains external | New usage hypothesis + functionality |
| Membership / comparison, checkout, entitlement, history | Compare four alternatives → test checkout → earned benefit → activation/fulfilment distinction → pause/resume or disable renewal | Mandatory lifecycle + commercial honesty |
| Business / overview, return queue and inspector | Physical receipt → condition grading → merchant goods decision → conditional local interception or normal return → exactly one billed service row → reconciliation | Corporate + business + functionality |
| Business / collection schedule, finance, team | Reserve eligible window → volunteer flexibility → verified simulated route use triggers credit → inspect/export invoice; role and site limits affect access | Corporate recurring value |
| Administration / sensitivity, demand and readiness | Change 1k/10k/100k, redemption, CAC/churn and incremental volume → inspect loss → distinguish demonstration funnel from real paid conversion | Business + evidence |
| Presentation / guided local demo, before/after gallery | Three deep-linked jury journeys, actual browser screenshots and limitations | Presentation artifacts |

## Readiness boundaries

1. **Mandatory:** calculator with refusal, lifecycle, corporate management, economics and demand demonstration.
2. **Product direction:** use the latest ecosystem architecture; keep conflicting commercial versions explicit.
3. **Existing implementation:** the old local backend contracts above, preserved unchanged.
4. **New interactive prototype:** local state transitions, plan/benefit calculations, postcard proof, assignments, C2C checklist, return triage, guarded interception, invoice and export, economic sensitivity.
5. **Commercial hypotheses:** willingness to pay, incremental service usage, retention, acquisition cost, physical fulfilment costs and new tariff viability. No simulated operation proves demand.
6. **External production integrations:** payments/fiscalization, live postal status and capacity, legal delegation/identity, official f.107 inspection, non-collection cover, print/delivery, merchant refunds, courier route verification, 1C/EDI. Local role switching demonstrates UX, not server authorization.

## Execution and acceptance

1. Preserve the current B screenshots as the before checkpoint; add the new entry without changing A/B/C.
2. Implement the coherent ecosystem with isolated styles and shared local state; keep primary journeys few and complete.
3. Run one focused calculation/transition test set, one build and one real Chromium journey/responsive capture pass. Fix concrete failures only; do not repeat the backend campaign.
4. Inspect actual desktop/mobile images, save a meaningful after checkpoint and a side-by-side gallery, then hand off local links and concise limitations.

## Delivered and verified

The ecosystem entry now contains 17 routes covering the landing, personal workspace, family, postcard atelier, C2C preparation, calculator, membership, corporate overview/returns/collections/finance/team, economic sensitivity, demand, readiness and jury walkthrough. Navigation and scenario operations work in local React state. Commercial versions are explicit. The 79 ₽ package has a dedicated explanation rather than a misleading purchase button: its service contract is unresolved. The calculator deliberately covers one dated service over one or three months; it is not the old backend's full dated annual basket.

Browser: Playwright Chromium 158.0.8127.18; the built-in browser was unavailable earlier in the campaign. Captured and visually inspected 1440×1000, 390×844 and a 1920×1080 home; full landing and full mobile home included. `screenshots/realignment/` preserves 48 PNGs across before, first render and refined delivery. The first capture's immediate SPA assertion and the continuation's fixture-reset setup were corrected; successful personal/family paths were not repeated. Final continuation evidence is `screenshots/realignment/after/continuation.json`.

Final focused checks: 9 calculation/state tests passed; TypeScript and Vite build passed. The earlier complete 23-test lab pass also verified the old A/B/C journeys, gallery and byte-for-byte preservation of the existing implementation. Code reviews found and prompted fixes for stale C2C approval, persisted inspection state, independently billed inspection, separated personal/corporate histories, persistent route cutoff, complete reset and keyboard skip navigation.

Visual review: the generated composition in `ecosystem/references/product-composition.png` informed the consumer activity/aside and return inspector. The actual frontend uses the official wordmark rather than the generated substitute; the existing box image rather than the generated branded box; actual Golos; functional rows and conditional actions rather than a decorative screenshot. The primary mobile task was reduced from a three-line to a two-line heading, and the postcard inscription was widened to prevent a stranded word. Palette, hierarchy, side navigation, editorial imagery and the inspection/decision sequence were compared against actual captures. These are deliberate product refinements, not a claim of pixel-identical reproduction or a 10/10 score.

Remaining weaknesses: limited scenario breadth and in-memory persistence; no real prediction engine or LLM; only one return fixture and one dated calculator service; no full corporate purchase/HR lifecycle or official demand experiment; no external execution or legal assurance. Dense corporate mobile screens require scrolling. The commercial result is a sensitivity model, not a validated market forecast. The next useful work is owner selection and contract clarification, not another decorative expansion.

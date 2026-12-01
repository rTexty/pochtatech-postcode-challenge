# Почта Премиум — design laboratory

## Product design engineering · latest entry

Three interface modes now share the postal identity: editorial marketing, a membership-first consumer app and compact operational workspaces.

- [Product](http://127.0.0.1:4313/ecosystem/) · [membership management](http://127.0.0.1:4313/ecosystem/#/membership) · [return queue](http://127.0.0.1:4313/ecosystem/#/business/returns) · [portfolio economics](http://127.0.0.1:4313/ecosystem/#/admin)
- [Four-stage comparison gallery](http://127.0.0.1:4313/comparison/product.html) · [design decisions and verification](PRODUCT_DESIGN.md)

Evidence: `screenshots/product/{00-before,01-taste,02-interaction,03-polish}` and `screenshots/product/journeys/verification.json`. The focused browser run covers consumer purchase/use/lifecycle, multiple returns and invoice reconciliation, roles, stress economics and mobile navigation. The model has 13 focused passing tests. Registries are local synthetic fixtures; no production integrations were added.

## Product realignment · preceding stage

The new ecosystem is at **http://127.0.0.1:4313/ecosystem/**. The earlier A/B/C visual explorations remain intact.

- [Personal workspace](http://127.0.0.1:4313/ecosystem/#/home) · [comparison and test purchase](http://127.0.0.1:4313/ecosystem/#/calculator) · [family](http://127.0.0.1:4313/ecosystem/#/family)
- [Business](http://127.0.0.1:4313/ecosystem/#/business) · [return-to-invoice journey](http://127.0.0.1:4313/ecosystem/#/business/returns) · [economic sensitivity](http://127.0.0.1:4313/ecosystem/#/admin)
- [Jury demonstration](http://127.0.0.1:4313/ecosystem/#/demo) · [before/after gallery](http://127.0.0.1:4313/comparison/realignment.html) · [source reconciliation and screen inventory](REALIGNMENT.md)

Local state lasts for the current page session; reload or “Начать заново” resets it. New commercial terms are explicitly versioned scenarios. The existing backend and its pricing are unchanged. Real payments, identity, printing/delivery, official C2C inspection, courier routing, merchant refunds and EDI are not connected. The proposed 79 ₽ package has an explicit unavailable-purchase state pending its service contract. The first demo price comparison covers one dated service over one or three months, not a full household-year basket.

Start with the existing `npm run dev` command below. `npm run build` packages all entries and the screenshot gallery. Focused logic checks: `node --test ecosystem/model.test.mjs`. Browser verification uses Playwright Chromium with `PLAYWRIGHT_CHROMIUM_EXECUTABLE` when the pinned browser is not installed. `scripts/realignment-qa.mjs after` preserves a new checkpoint and refuses to overwrite one.

## Earlier visual exploration

Three independent frontend concepts. Local synthetic data only; no production backend, postal actions, payments or external runtime resources.

## Run

```sh
cd postcode-challenge/tracks/T3/design-lab
npm ci
npm run dev
```

Open http://127.0.0.1:4313/ for the comparison gallery.

| Concept | Landing | Consumer home |
|---|---|---|
| A | http://127.0.0.1:4313/concepts/A/ | http://127.0.0.1:4313/concepts/A/?view=home |
| B | http://127.0.0.1:4313/concepts/B/ | http://127.0.0.1:4313/concepts/B/?view=home |
| C | http://127.0.0.1:4313/concepts/C/ | http://127.0.0.1:4313/concepts/C/?view=home |

The same home routes adapt to mobile. Append `&state=empty`, `&state=loading` or `&state=error` to inspect fallback states. Error Retry restores the fixture. The storage extension is a confirmed local simulation, consumes the one December allowance and survives reload within the same browser tab. A fresh browser context resets the demonstration. No payment information is requested.

## Review

- [Design review and recommendation](DESIGN_REVIEW.md)
- [Reference map and access limitations](references/REFERENCE_MAP.md)
- [Comparison page](comparison/index.html)
- `concepts/A/generated/`, `concepts/B/references/`, `concepts/C/references/`: generated visual concepts, preserved independently from code-native implementations.
- `screenshots/{A,B,C}/00-initial`, `01-refined`, `final`: real full-resolution browser captures; intervening checkpoints are retained.
- Each concept has a concise `REVIEW.md` with its refinements and intentional deviations.

## Build and verification

```sh
npm run build
npm run preview
```

The built gallery runs at http://127.0.0.1:4314/. The build includes the screenshot archive and reference map. Use a local HTTP server rather than opening TypeScript entry HTML directly with `file://`.

With the dev server still running, install a test browser and run the local checks:

```sh
npx playwright install chromium
npm test
npm run capture -- A another-checkpoint --wide
```

Capture refuses to overwrite an existing checkpoint. It records 1440×1000 desktop landing/home, full landing, 390×844 mobile home, full mobile home and a mobile landing check. `--wide` adds 1920×1080 home.

In this workstation the Browser/IAB host was unavailable, the Chrome connector had no Chrome executable, and the pinned browser download stalled. Verification used the already installed Chromium headless shell 158.0.8127.18 through Playwright. To reuse that local binary:

```sh
export PLAYWRIGHT_CHROMIUM_EXECUTABLE=/Users/rtexty/Library/Caches/ms-playwright/chromium_headless_shell-1254/chrome-headless-shell-mac-arm64/chrome-headless-shell
npm test
```

No system browser or security settings were changed. These are Chromium results, not Safari, Firefox, Edge or physical-device certification.

## Preserved product contracts

The implementation under `../implementation/` is read-only. `references/implementation-baseline.json` records source hashes; a test compares all 68 original source/artifact files. Database state and dependencies are outside this source hash inventory and were not accessed by the prototype.

Illustrative prices and limits come from `../architecture/FINAL_PRODUCT_SPEC.md` and `BUSINESS_RULES.md`: Home 29 RUB/month; Business 900 RUB first location plus 450 RUB each additional. Ordinary postal services remain separately billed. Shared fixtures are in `shared/fixtures.ts`; all three concepts use the same people, parcel states, allowance and renewal date.

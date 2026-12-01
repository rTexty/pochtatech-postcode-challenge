# Lifecycle integration

## Run from a clean archive

Extract the product archive into a fresh directory. From the directory containing `package.json`, use Node.js 22.13.1 and run the tests. The archive has no package dependencies to install.

```sh
node --version
npm test
npm start
```

Expect `node --version` to print `v22.13.1`. Open the local application at http://127.0.0.1:7302. For the grant walkthrough, use a fresh demo database so the seeded maker grant and approved F1 reversal are available.

Use the synthetic accounts and setup in [README](README.md). Dates in effective intervals are inclusive at the start and exclusive at the end. Meter segment endpoints are UTC instants.

## Browser walkthrough

1. **Retire a meter.** Sign in as `ops-n`, open «Отделения» → N-03 → «Счётчики и применимость ресурсов», and install a fresh water meter with unit `m3`, register `main` and boundary `own`. Copy the ID from the receipt. Under that ID, open «Начальный сегмент или замена» and save a segment starting an hour before the current UTC time with factor 1. Open «Сегменты» and save the displayed revision. In «Снять счётчик с эксплуатации», enter a reason and attach a signed PDF with the final UTC observation, value, document number, and signer. Use a final observation after the segment start and before submission. Confirm and submit. The card shows the facility-local retirement date, exact UTC boundary, final value, proof and audit event. Reopen «Сегменты» and «Показания» to see the dated segment and final observation. Enter the saved revision to see the open predecessor segment. Sign in as `employee-n` to repeat the history checks and confirm the meter has disappeared from «Сегодня». `employee-s` cannot open this meter's history. A new meter without a segment or observations can be retired with a reason alone. Some seeded meters have observations dated ahead of the live server clock, so use the new meter for this walkthrough.
2. **Review rights.** As `maker-n`, open «Тарифы», select P1, and prepare «Права плательщика» for 2027-01-01 through 2027-02-01. Use `ev-terms-generic`, a reason, boundary `branch`, variable lease, and a postal share of 1. Record the draft receipt. As `regional-n`, open P1 and inspect «История договорных прав», including the document and the author. Open «Независимая публикация», select the draft, confirm the review, and publish. As `poster-n`, filter «Права на дату» by 2027-01-31 and then 2027-02-01 to see the exclusive end date. The published row shows both audit event IDs. Access to full rights history requires read grants covering both payers. Drafts additionally require the scoped publication grant and an independent reviewer.
3. **Switch a directory entry.** As `it-n`, prepare a resource entry for the existing key `gas` with unit `m3`, explicit applicability, a reason, and new start 2027-03-01. Save and open «Предпросмотр». In the previewed row, choose the existing gas version in «Закрыть с 2027-03-01» and publish. The predecessor shows 2027-03-01 as its exclusive end, plus the successor ID and audit event. Its original definition and ID stay available to previously issued references. Publishing this overlap with «Сохранить открытым» returns a conflict.
4. **Administer access.** As `security-n`, open «Аудит». In «Действующие права, доступные для отзыва», search for `maker-n`, `finance.propose` and account `P1`. Check the actor, capability and North account scope `P1, P2, P3, P4, OCT-1` in the result and the «Отозвать право» selector. Enter a reason and revoke the grant. The desk opens its audit history. Expand the event in «Открыть» to see the revoked capability, recipient and reason. The grant drops out of the active directory. A new or replayed proposal by `maker-n` returns 403. The previously approved F1 posting returns 409 for stale maker authority and creates no ledger entry. The grant is seeded and has no issue event.
   To exercise the visitor template, use «Выдать право записывать посетителей» for `u-employee-n`. The active directory shows the grant ID, validity and creation event. Sign in as the employee and enter visitors at N-03. Revoke the issued grant with a reason and verify that further writes are refused. «ID права для поиска в журнале» opens both events subject to current audit and grant scope.
5. **Verify applicability and triage.** As `regional-n`, open N-05 and set «Применимость на дату» to 2026-11-10. Gas shows «неприменимо · подтверждено». Use the same date at N-14 to see «применимость неизвестна», and at N-03 to see «применяется». The confirmation is scoped to its recorded period. Open «Дела» to see North's mandatory due dates and case statuses. The regional queue grant carries operational metadata. Existing detailed triage, case mutation, and payer permissions still govern richer views and actions.

## API and storage behavior

- `POST /api/meters/:id/retire` takes the ordinary mutation envelope plus `reason` and optional `closingEvidenceId`. An active segment requires a matching signed PDF on the same meter, register and unit. Its final observation must fall in that segment and follow prior observations or agree with the existing observation at that instant. The server sets the UTC cutoff and records the facility-local date. Retirement, the final observation when new, evidence review and the receipt commit together. Existing readings at or beyond the cutoff must be resolved before retirement. New observations at or after the witnessed final instant are rejected, including CSV rows previewed before retirement. Accepted command receipts replay by operation ID subject to live authorization.
- `GET /api/meters/:id/segments?revision=…` uses meter-reading scope. The retirement record projects the segment end at and after its recorded revision. The meter card also carries the current retirement summary. The final value is recorded at the observation instant on the act. The interval between the observation and the server cutoff does not imply estimated usage.
- `GET /api/accounts/:id/terms?kind=rights&effectiveOn=YYYY-MM-DD` shows rights intervals, evidence, actors and event IDs. The existing tariff history uses the same draft visibility rule. The grant directory is `GET /api/grants`. It supports exact filters for `actor` (login or user ID), `capability`, `accountId` and `payer`, with `limit` and `cursor` for pagination. Account and payer filters match explicit grant scope values. The authenticated region bounds the directory, and a single current `grant.manage` grant must cover the full target scope. Account regions come from the accounts’ facilities. Historical grant events can be found with `GET /api/audit?entityId=<grant-id>` under current audit and grant scope.
- `POST /api/config/:id/action` accepts `predecessorId` with a valid publication preview. This can close one earlier open publication of the same kind, key and menu. A stale or wrong predecessor, bounded overlap, or overlap with any other publication conflicts. Publication and closure share one event and transaction. `GET /api/config?revision=…` projects successor closures recorded by that revision. Existing records keep their pinned configuration IDs.
- `GET /api/branches/:id?effectiveOn=YYYY-MM-DD` returns scoped applicability for the date. Affirmative records and explicit N/A network facts supply evidence. A missing record stays unknown. This view has no applicability editor.

## Rates and deployment

Live tariff submission already supports energy prices by metered register with flat or tiered rates, slice or billing-period accumulation, a fixed charge, and VAT. The Russian form enters a single register with one tier, a fixed charge and VAT. New live submissions still reject demand and signed zone eligibility terms. Replay can use the seeded signed OCT-1 day/night alternative with comparable usage. The replay engine also admits a demand charge when it has a reviewed, invoice-matched supplier determinant. The laboratory inputs are synthetic assumptions. This change adds no new live night, fixed-charge comparison, or demand terms authoring.

Database startup creates the additive tables and view for existing SQLite databases. Fresh demo databases seed the North `triage.queue.read` grant. On a retained database, provision that grant to the intended regional user through the deployment's access provisioning process. Grant issuance in this UI delegates visitor entry. The directory also supports revocation of existing grants within the officer’s current authority. Production identity, reliable server time, and signed acts and tariff instruments come from the deployment. For meter closings the application checks the instrument's recorded signer, document reference, and matching claim. Signature authenticity depends on the operating review.

## Verification and changed files

From `product`, run `../reference/runner/node --test` where loopback is available. If the sandbox denies bind, use the repository's HTTP transport with the pinned runner.

```sh
mkdir -p .lifecycle-tmp
OPENSSL_CONF=/dev/null TMPDIR="$PWD/.lifecycle-tmp" ../reference/runner/node --import ./scripts/local-test-http.mjs --test
```

- `src/lifecycle.js`, `src/db.js`, `src/api.js`, `src/services.js` implement storage, guards, scoped history, and commands.
- `src/domain.js`, `src/network-facts.js` preserve interval replay and historical meter coverage.
- `src/seed.js` adds the operational regional grant to fresh fixtures.
- `public/operations.js`, `public/facilities.js`, `public/directories.js`, `public/terms-desk.js`, `public/case-view.js`, `public/app.js` connect the existing Russian screens.
- `test/lifecycle.test.js` adds direct HTTP and SQLite regression tests.
- `LIFECYCLE.md` records the API behavior, browser walkthrough and deployment dependencies.

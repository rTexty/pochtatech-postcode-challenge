# S3/C3 daily reading estimates

The standalone N-03 browser record showed a gas reading of 0 → 10 m³ with no cost. Before this change, N-03 water also returned a null cost and electricity and heat lacked opening readings. For accounts with terms, the old calculation used the latest published version and its first tier. For example, an October Branch A interval with a raw change of 100.002 m³ and a 2.5 multiplier would have returned 1,300,026 kopecks using the November rate and omitting the multiplier. It now prices 250.005 m³ using the October rate and returns 2,500,050 kopecks.

## N-03 acceptance fixtures

Each fixture uses an accepted opening reading at `2026-11-01T00:00:00.000Z` and a proposed reading at `2026-12-01T09:00:00.000Z`. The local opening and closing times are 1 November at 03:00 and 1 December at 12:00 in Europe/Moscow. The employee desk estimates the consumption between those observations. New readings of any duration use their actual endpoints.

All four terms are version 1, published for the respective N-03 account, native unit and register. They cover 1 November 2026 through the start of 1 January 2027 in Europe/Moscow. Each meter uses its initial segment and a multiplier of 1.

| Meter and register | Opening reading and values | Published terms | Dated evidence | Preview and save |
| --- | --- | --- | --- | --- |
| `m-n03-water`, `main` | `rd-n03-water-1000`, 1,000 → 1,100 m³ | `tv-ACC-N03-W-reading-demo` | `ev-n03-reading-terms-W` | 100 m³ × ₽100/m³ = **₽10,000** (1,000,000 kopecks) |
| `m-n03-e`, `day` | `rd-n03-electricity-0`, 0 → 100 kWh | `tv-ACC-N03-E-reading-demo` | `ev-n03-reading-terms-E` | 100 kWh × ₽5/kWh = **₽500** (50,000 kopecks) |
| `m-n03-heat`, `main` | `rd-n03-heat-0`, 0 → 2 Gcal | `tv-ACC-N03-H-reading-demo` | `ev-n03-reading-terms-H` | 2 Gcal × ₽2,000/Gcal = **₽4,000** (400,000 kopecks) |
| `m-n03-gas`, `main` | `rd-n03-gas-0`, 0 → 10 m³ | `tv-ACC-N03-G-reading-demo` | `ev-n03-reading-terms-G` | 10 m³ × ₽7/m³ = **₽70** (7,000 kopecks) |

## Calculation and assumptions

- The opening is the preceding accepted reading on the same meter and register. A usable estimate requires one covering meter segment, compatible units, a positive multiplier, and an active account matching the meter’s facility and resource. `delta` remains the reading change. `costEstimate.quantity` gives the measured consumption after applying the multiplier when the interval supports it.
- The estimate uses published facility dates and one applicable published tariff. A reading can close an interval exactly at local midnight when the tariff ends. Usage after midnight needs coverage for that later time. Comparison-only and unpublished terms are excluded.
- The supported tariff has a single open rate for the register, slice accumulation, no additional eligibility or load requirements, zero fixed charge and no demand charge. The stored rate can include VAT or have zero VAT. Decimal quantities, multipliers and rates are calculated exactly and the final estimate is rounded half-up to integer kopecks.
- An unsupported or ambiguous interval returns `projectedCostK: null` and a `costEstimate.reason`. The receipt preserves the observed change and supplies the physical quantity when it can be established. A priced receipt includes the opening ID, interval, time zone, meter segment, multiplier, rate, effective dates, tariff version, evidence IDs and explicit synthetic flag. Estimates create no invoices, costs or settlement entries. Existing access checks still govern the underlying evidence.
- The fixture terms and electricity and heat openings are seeded in new demo databases. An already initialized database keeps its readings and terms. Its readings price against its own dated terms, and a missing term or opening yields an explicit unpriced receipt.

## Run locally

Use Node.js 22.13 or later. From `product` run the suite and start a clean, disposable demo with a new SQLite path.

```sh
npm test
BALANCE_DB="$PWD/var/reading-cost-demo.sqlite" npm start
```

Open http://127.0.0.1:7302, choose `employee-n` on the local login screen and open **Сегодня**. Choose an N-03 meter, leave the default timestamp, and enter the closing value from the table. Select **Предпросмотр**, then **Сохранить показание**. Gas displays the synthetic equation, the local interval and the tariff version in both results. To reproduce the opening-to-closing example again, start with a fresh demo database.

## Verification

- Regression-first run through the local HTTP shim reproduced the null water cost, missing estimate metadata on historical previews and missing N-03 gas terms. Native loopback in this sandbox failed with `EPERM`.
- The focused test exercises the real HTTP parser, routes and SQLite database. It verifies all four preview/save receipts, the historical October and November tariffs, the exact midnight boundary, the multiplier and half-up rounding, and refusal reasons for missing or ambiguous terms and unsupported charges, tiers or meter segments. It also checks scoped denial, idempotent gas save, duplicate water CSV commit and stable accounting table counts.
- Node.js v22.13.1 reported 4 of 4 focused tests and 120 of 120 full-suite tests passing, with 92.41% line coverage across the files exercised by the full suite.
- The employee desk script passed a syntax check. Its formatter produced the gas equation and dated tariff and showed readable units with an unpriced result in a Node runtime check. An interactive browser run was unavailable in this sandbox.
- For environments with the integrated snapshot runner and a restricted loopback interface, run the following from `product`.

```sh
mkdir -p .reading-cost-tmp
OPENSSL_CONF=/dev/null TMPDIR="$PWD/.reading-cost-tmp" ../reference/runner/node \
  --import ./scripts/local-test-http.mjs --test test/reading-cost.test.js
OPENSSL_CONF=/dev/null TMPDIR="$PWD/.reading-cost-tmp" ../reference/runner/node \
  --import ./scripts/local-test-http.mjs --test
```

## Changed files

- `src/services.js` computes the interval estimate and reason shared by preview and save.
- `src/api.js` reads preview from a consistent snapshot and forwards the estimate in the save receipt.
- `src/seed.js` defines the four dated synthetic terms and their local evidence and opening readings.
- `public/app.js` renders the equation or the reason, localizes the employee desk resource and unit labels, and labels the four built-in work types.
- `test/reading-cost.test.js` covers S3/C3 and the estimate safeguards.
- `READING_COST.md` records the cases, setup and results.

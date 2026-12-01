# Measuring a repair's physical effect

A repair linked to a case has a treated meter, an independently scoped control meter and a prospective measurement plan. A worker records completion with a photo. Another employee reviews the work. The work page then accepts the plan and two kinds of measurement instrument. Identified reviewers check the claims against the PDFs. The system records what those reviewers accepted.

## Admission and calculation

The treated meter must belong to the case's facility, account and resource. The control belongs to a different facility and account in the same region. Resource, native unit, register and metering boundary must be comparable. Upload, approval and calculation check the user's grants on both facilities. The server records the actor, work version and approval time. The opt-in fixture clock additionally records the real registration time. An approved plan fixes both nonoverlapping twelve-month UTC windows, the reason for the chosen control, service and exposure metrics, materiality and the final admission date. It must be approved before the post period. Issuance follows the end of the reported months, and the latest admission is 45 days after the window ends.

Upload a PDF through `POST /api/evidence` with the work as parent, its date, signer, document reference and one structured claim. All three claim types identify the work and case.

| Instrument | Required content |
|---|---|
| `measurement_plan` | Treated and control meters, native unit, `preFrom`, `preTo`, `postFrom`, `postTo`, `admitBy`, materiality, service minimum, service metric, exposure metric and matching rationale. |
| `measurement_observations` | Frozen protocol, phase and unit. Each closed month identifies the treated and control measurements and their source references. |
| `measurement_service` | The same months and protocol, independent service references and levels, both exposures and explicit checks for weather, hours, occupancy, changes to the meter or control, offsets and serial dependence. |

A different authorized reviewer approves the plan and admits paired observation/service documents using `POST /api/work/:id/measurement`. The commands use the normal operation ID, expected version, session and CSRF protection. Matching repeated commands recover their receipt. The data and audit event commit together. `POST /api/work/:id/action` with `action=verify` computes the result from admitted sources. The work card displays the result and links its instruments. Insufficient data, a changed meter version, an unaddressed confounder or incompatible exposure yields a hold.

For each calendar month, subtract the pre-period treated–control difference from the post-period difference. Express the twelve paired differences relative to positive mean treated baseline. Confirmation requires the upper end of a two-sided 95% paired-t interval to clear the prespecified negative materiality threshold. The separate sensitivity aid assumes independent periods, CV 8%, a two-sided 5% test and 80% power. Under those assumptions it estimates 9.1% for 12+12 periods and 11.2% for 6+12.

## Local reproduction

From the extracted application, make a fresh disposable database. The small fixture bootstrap grants a synthetic assignee the scoped permissions to attach the completion photograph. All subsequent work, evidence, review and verification transitions go through the HTTP API.

```sh
demo_dir=$(mktemp -d)
export BALANCE_DB="$demo_dir/measurement.sqlite"
BALANCE_SCALE=0 node scripts/reset.js
node src/measurement-fixture.js --bootstrap "$BALANCE_DB"
BALANCE_MEASUREMENT_DEMO=1 BALANCE_PORT=7342 node src/server.js
```

In a second terminal in the same application directory, run `node src/measurement-fixture.js --run 7342 8`. Open the resulting work path as `ops-n`. Repeat on another fresh database with threshold `9`. `node --test test/measurement-live.test.js` also exercises the incomplete, confounded, changed-control and retry paths.

Using the same twelve synthetic effect pairs, the running service returned −11% and a 95% interval of −13.0092% to −8.9908%. An 8% threshold passed. A 9% threshold held. The positive path carried five reviewed PDFs, 48 measurement references and 24 service references. These numbers characterize the fixture. Field savings require independent observations at operating facilities.

# Balance interface handoff

The application uses scoped fixture identities, a local HTTP API and SQLite. Each rehearsal uses synthetic events. Start from the product [README](README.md). Browser and independent approval sessions must use distinct profiles.

| User journey | Actions and evidence |
|---|---|
| Facility and photograph | IT drafts the dated parcel-point branch type, previews its hash and publishes it. A manager filters North by that type, creates a branch with area, floors, responsible employee, time zone and working hours, then attaches a photo to a draft version. A regional reviewer publishes it. Inspect the version, reason, actor, media and filter on return. A South employee receives an out-of-scope response. |
| Typed directory | IT creates text, number, date and Boolean fields on an equipment type. Preview and publish, register equipment at N-03, filter for the recorded Boolean false, retire the type, then recover the original record by its pinned version. Earlier equipment and work remain readable. |
| Meters and daily work | Operations registers the meter, creates a segment, then attaches distinct signed closing and opening instruments for a replacement. The branch worker acknowledges a cleaning job, records completion with an image and a separate manager checks it. The work journal records each actor. A mandatory verification cannot move beyond its due date. |
| Tariffs and rights | Finance drafts dated tariff or payer terms with an account instrument and reason. An authorized independent reviewer checks the pinned version. Existing invoices and issued exports preserve their revision. OCT-1 demonstrates a specifically entitled tariff alternative. |
| Four-account settlement | The posting desk shows eight payer rows and one common check. C01 separately compares two hypothetical 100-ruble lines. One is collectible. Gross is 100 rubles and the average is 50 per reviewed account. The comparison adds no money to the actual ledger. Download the scoped CSV and XLSX. |
| Approvals, evidence and refusal | Create and check the F1 reversal with distinct identities. An ambiguous acknowledgement is retried with the pinned operation. N-A explains the dated price change, N-14 requests evidence. A landlord's monetary attribution remains separate from the physical-cause decision. |
| Regional operations | Compare matched resource units, coverage and exclusions. Follow equipment, reminder, case or primary evidence references according to the current role. Review access to issued reports on download. The measurement and lifecycle addenda document the final admission rules. |

## Source and verification

The browser code is organized into [facilities](public/facilities.js), [operations](public/operations.js), [directories](public/directories.js), [terms and grants](public/terms-desk.js), [network](public/network-view.js), [cases](public/case-view.js), [finance](public/finance-desk.js) and [finance history](public/finance-history.js). Scope helpers, uploaded evidence and typed request values are in [interface data](public/interface-data.js). The release runs through the real entry point and its complete tests using Node 22.13 or newer.

The interface owner's initial 104 tests passed on fresh SQLite using the request-handler transport allowed in its isolated worktree. The campaign subsequently records real socket, browser, export and independent review results separately. [Measurement](MEASUREMENT.md) · [Meter and configuration lifecycle](LIFECYCLE.md)

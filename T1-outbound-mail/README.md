# Смена — local dispatch desk for OPS 114000

«Смена» is a standalone, local, deterministic demonstration of the T1 dispatch desk. It uses Node.js built-ins only: `node:http` for the API/UI server and `node:sqlite` for transactional persistence. There are no runtime package dependencies and no network service dependencies.

The user interface is Russian. Technical documentation is English. All screens and printable artifacts are marked `Демонстрация · вымышленные данные`; simulated controls are marked as such in the UI.

## Requirements

- Node.js 22.13 or newer
- A loopback-capable local browser

## Start

```sh
npm start
```

Default listen address: `http://127.0.0.1:7301`.

Useful environment variables:

- `PORT` — default `7301`
- `HOST` — default `127.0.0.1`; do not expose this demo outside loopback
- `SMENA_DB` selects the SQLite file. The default is `var/smena-<dataset>.sqlite`.
- `SMENA_SEED` — `surrogate` (default), `sample`, or `organizer`

Dataset selection is explicit and visible in the UI:

- `surrogate`: bundled fictional full surrogate, copied once from `../reference/surrogate.json` when available, otherwise the small testable sample is used.
- `sample`: `data/sample-surrogate.json`, a compact deterministic synthetic fixture.
- `organizer`: authorized local extract at `data/organizer.json`. The authorized director working copy can contain this extract. The standalone source archive contains only the fictional surrogate and sample.

If an explicitly selected seed is absent or invalid, startup fails with a diagnostic. The loaded dataset label and SHA-256 digest are displayed in the header.

## Demo actors

These are public fixture credentials for the local demo only:

| Role | Login | Password | Purpose |
| --- | --- | --- | --- |
| Operator | `operator` | `operator-demo` | scan, decide, place, close, print request |
| Supervisor | `supervisor` | `supervisor-demo` | verify facts, independent observation, paper disposition, demo controls |
| Courier | `courier` | `courier-demo` | handoff receipt |

The session cookie is HttpOnly and SameSite=Strict. Mutations require the server-issued CSRF token and same-origin request metadata.

## Test

```sh
npm test
```

The suite uses Node's built-in test runner. In this G7.5 successor it contains 93 tests: the original 82 plus regressions for shipment lookup/history, post-release journal consistency, structured media/body rejection, printable page geometry/layout, label/form document lookup by member-bin physical token, preview pagination, redirected-leg custody guidance, and pending move/removal custody projection. It covers canonical encoding, strict index/range handling, authentication and CSRF behavior, scan fixture shape, command idempotency, lease expiry, duplicate scans, SQLite restart persistence, deterministic audit replay, tamper detection, and a partial handoff path that passes through physical placement, independent inventory, document generation, controlled print, paper observation/disposition, partial-release approval, terminal receipt, and QR verification.


## Lookup, document and media boundaries

Search distinguishes shipment lookup from generated documents. Exact shipment identifiers return item rows with the authoritative state (held, certified/pending, placed, closed, released or retained), physical/bin evidence where present, open holds, batch/stream scope and the next operator action. Label and form 23а searches remain document searches and can return current or archived generated documents across historical demo streams. In addition to exact document identifiers and directions, they exact-match the physical bin token recorded in the immutable document inputs: the label subject token for labels and any member-bin token for forms. A missing result distinguishes “not created yet” from “no match” in the UI. The destination field is scoped to bin/document direction or index lookup, not shipment filtering. When a leg is superseded, lookup binds placement authority to the successor/predecessor leg edge: the old leg is explicitly superseded, while the successor is directed to reconcile physical custody, remove the item from the predecessor bin when required, and scan/reassess before any close-bin guidance appears. Pending physical instructions take precedence over ordinary custody fallback without changing custody: a live move shows the active source bin as actual custody and the target only as `proposedLocation`/«предложено» until the move command commits; a live removal shows the actual source and removal confirmation. Expired, uncertain or invalidated instructions remain unresolved physical actions rather than reverting to closure guidance.

Printable documents and non-operative previews carry document-specific top-level `@page` rules: labels use 100 mm × 70 mm stock, while form 23а and the acceptance passport use portrait A4. Controlled print bodies are produced from the frozen document inputs plus attempt metadata; preview bytes and render hashes stored with historical documents are not rewritten. If paper printed before this correction is physically defective, account for that copy through the existing paper workflow and issue a replacement attempt rather than mutating the historical document.

JSON mutation endpoints accept only `application/json` bodies up to 2,000,000 bytes. Unsupported media types return structured HTTP 415; oversized bodies return structured HTTP 413 without executing the command, and the server remains usable. CSRF, same-origin, session and revision checks are unchanged.

The scan cue displays lease freshness relative to the authoritative fixture/server clock, not browser wall time. It also names the target bin location/token and distinguishes scanner token capture from manual visual verification. The server still revalidates the lease, revisions, capacity and evidence atomically when placement is confirmed; a stale/expired UI refreshes the operator state before retry.

## Audit verification

Open the journal section and download `/audit`, or save the response body to a file. Then run:

```sh
npm run verify-audit -- path/to/audit.json
```

For transfer mode, copy the exact QR text shown on the passport page and run:

```sh
npm run verify-audit -- path/to/audit.json 'SMENA1:<batchId>:<batchRevision>:<digest>'
```

Without QR text the verifier performs internal-consistency verification and prints a warning. Tampering with event payloads, hashes, artifact bytes, receipt linkage, or QR text exits nonzero.

## Reset and rehearsal

Supervisor controls in the shift console advance the persisted logical clock and create isolated demo streams:

- `baseline` — the normal deterministic 18-position demo stream.
- `rehearsal` — the pickup rehearsal stream with the same routing baseline plus an inactive alternate plan version for controlled plan activation.

Reset preserves previous event streams and handoff history in the same SQLite database. It is deterministic because the logical clock starts again at the fixture time; it is not a destructive database wipe.

## Architecture notes

- Every command is handled inside `BEGIN IMMEDIATE`; state is reread in the transaction, expected revisions are checked, mutations and idempotent receipts are committed together.
- Command keys are scoped to actor and stream. Repeating the exact canonical input returns the original receipt; changing the input with the same key returns `KEY_REUSED`.
- The active physical placement uniqueness invariant is enforced by SQLite in addition to command logic.
- Event exports use canonical JSON object ordering, safe integers, hash chaining, artifact hashes, and passport digest verification.
- Scan never confirms physical placement. It creates a leased decision/reservation/pending action only when evidence currently certifies dispatch.
- Readiness is derived at evaluation time from roster, custody, independent observation, current documents, effective copies, print uncertainty, and cutoff state.

## Important operational limitation

This is a controlled local demonstration, not a production postal system. Printed output depends on what the operator physically observes and records; browser/device acknowledgement is never treated as paper custody.

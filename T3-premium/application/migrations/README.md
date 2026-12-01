# Versioned migration snapshots

`0001_baseline_schema.sql` through `0004_e4_payment_billing.sql` are byte-oriented snapshots of the executable migration SQL currently embedded in `src/db.js`. The executable runner is intentionally centralized in `src/db.js` tonight because the pre-existing schema was one legacy idempotent DDL bundle and must remain compatible with already-created demo databases.

The operational contract is:

- every migration has an ordered immutable id;
- application is recorded in `schema_migration` with SHA-256 checksum and timestamp;
- already applied ids never rerun;
- `PRAGMA user_version` equals the number of registered migrations;
- domain lanes submit `migration-requests/` instead of editing this directory;
- E1 must update the SQL snapshot, executable migration, tests and this README together.
- `0003_e3_corporate_logistics` is the accepted E3 additive corporate returns/interception/flexibility/billing-traceability schema.
- `0004_e4_payment_billing` is the accepted E4 additive payment intent/event/activation/binding/refund schema; it is numbered `0004` only because centralized ordering must be unique after E3.

Do not hand-edit an already applied migration. Add `000N_new_change.sql` plus a matching migration descriptor through E1.

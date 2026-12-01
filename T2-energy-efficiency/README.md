# Баланс / Energy settlement desk

With Node 22.13 or later, run `BALANCE_MODE=demo npm start` for the isolated 38,000-facility training environment at http://127.0.0.1:7302. The training page includes fictional accounts. Plain `npm start` initializes an empty operational database. Use separate BALANCE_DB paths for training and operational data. See [local operation and recovery](docs/balance/operations.md) for provisioning, inference and backups.

| Operator | Demonstration |
|---|---|
| Сотрудник отделения | Choose gas, water, heat or electricity at N-03. Preview a reading, record the result, inspect reminders and the facility photograph. |
| Руководитель отделения | Open the water case at N-B. Read the payer and next check. Select N-14 to see the evidence-limited answer. |
| Финансы · подготовка / согласование / проведение | Use three independent sessions. Create a proposed adjustment, read the project as the checker, approve the matching evidence, then post the signed line from the posting desk. Open or copy the stable project link between sessions; the next actor and state are shown in the desk. |
| Финансы · проведение | In Финансы post the prepared F1 reversal. The receipt shows −1,050 kopecks, a 1,500-kopek postal settlement, 400 kopecks of verification cost and an 1,100-kopek net. Open Сопоставить счета for the four-account cohort, its sole shared cost and scoped CSV/Excel downloads. |
| Региональный руководитель | Inspect network comparisons and downloadable reports, including the two explicitly synthetic November heat examples N-H1/N-H2 and preserved N/A or unknown rows. Архивный расчёт replays each of the two G3 synthetic datasets from the included observation files. |
| Справочники / администратор доступа | Preview and publish typed directory changes; manage only the bounded visitor-writing delegation with scope, expiry, revocation and a visible receipt. Historical entities refer to their dated versions. |


Startup resilience is part of the demonstration. The first HTML response contains a meaningful Russian login shell, a no-JavaScript explanation and diagnostics. If the ES module is blocked, the non-module `boot-fallback.js` path can sign in and open a limited emergency desk for reading submission and reminder acknowledgement; financial and network decisions remain unavailable there. This is a recovery path, not a replacement for the full interface.

The seed version is `t2-balance-seed-2026-11-27.2`. Recognized databases created with the earlier `.1` seed open normally with their existing users, history and seed version intact; they do not gain the N-H1/N-H2 heat examples automatically. Use a new `BALANCE_DB` file, or run `npm run reset` with `BALANCE_DB` pointed at a disposable database, only when you specifically want a fresh .2 demonstration containing those examples.

`npm test` runs isolated Node tests. `node --test --experimental-test-coverage` includes coverage. `BALANCE_HOST`, `BALANCE_PORT` and `BALANCE_DB` change the local binding and SQLite path. For a new untouched demonstration, point `BALANCE_DB` at a new file. `npm run reset` replaces the selected demonstration database. Stop the server first and select a disposable file when resetting.

The same-origin JSON API is under `/api`. It uses server-side session cookies, CSRF tokens for mutations, scope checks and SQLite transactions. Read responses contain `data`. Mutation requests carry an operation ID and expected version. Financial amounts use integer kopecks. Each report has an immutable binary and a digest. The workbook's data worksheet contains the same signed amounts as the CSV. Provenance appears on a separate worksheet.

Evidence-grounded answers use deterministic calculations. The local service has no model-inference dependency. Meter records, consumption, labor, contract conditions and economic opportunities are synthetic. Physical savings require independently matched observations with adequate statistical power. User grants, bill terms and layouts require external approval for operational use.

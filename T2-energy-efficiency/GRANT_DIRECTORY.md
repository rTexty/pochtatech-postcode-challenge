# PF-01 grant directory handoff

Open «Аудит» as `security-n`. Search «Действующие права, доступные для отзыва» for `maker-n`, `finance.propose` and account `P1`. The grant row and revoke selector identify `u-maker-n`, North and the complete account list `P1, P2, P3, P4, OCT-1`. Enter a reason in «Отозвать право». The desk opens the grant audit history, where the event row identifies the actor and «Открыть» shows the recipient, capability and reason. The revoked grant disappears from the directory.

`GET /api/grants` filters by exact `actor` (login or user ID), `capability`, `accountId` and `payer`. Account and payer filters match explicit scope values. The cursor is bound to the officer, filters, revision and visible grant IDs. Lookup and revocation share a live scope check that requires one current management grant to cover the entire target. Account regions come from the accounts’ facilities. Grant audit events use the same scope check in addition to audit access. Issuance stays limited to regional `visitors.write`.

## Changed files

- `src/lifecycle.js` resolves account and facility locations, checks full grant coverage and builds the active directory.
- `src/api.js` filters and paginates the directory, checks scope inside the revocation transaction before receipt replay and protects grant audit events.
- `public/terms-desk.js` adds Russian search fields and scope descriptions, retains filtered pagination and opens the audit history after revocation.
- `test/grant-directory.test.js` covers the seeded finance workflow and live account, payer and region boundaries through production handlers.
- `test/lifecycle.test.js` updates the visitor-only default assertion and exercises visitor entry before, during and after delegation, with pagination and audit history.
- `LIFECYCLE.md` starts with clean archive instructions and includes the revised walkthrough and API behavior.
- `GRANT_DIRECTORY.md` records the handoff and verification.

## Verification

Loopback bind returned `EPERM`. The repository’s local HTTP shim exercised Node’s HTTP parser, production handlers and real SQLite. The grant panel test exercised rendering and form handlers with a simulated UI. Browser and keyboard interaction were outside this run.

The focused command passed 13 tests on Node.js 22.13.1.

```sh
mkdir -p .pf01-tmp
OPENSSL_CONF=/dev/null TMPDIR="$PWD/.pf01-tmp" ../reference/runner/node \
  --import ./scripts/local-test-http.mjs --test \
  test/grant-directory.test.js test/lifecycle.test.js tests/independent/10-authz.test.mjs
```

- `security desk discovers and revokes the seeded finance grant before F1 posts` reproduced the visitor-only directory before the fix. With the fix, it exercises search, selection, reasoned revocation and audit. The maker’s new and replayed proposals return 403. The approved F1 post returns 409 for stale maker authority, and the ledger rows are identical before and after.
- `grant lookup, revoke and audit honor live account, payer and region coverage` initially reproduced a successful mixed-region revocation. It now verifies whole-scope coverage, same-region account grants, foreign account and recipient denials, payer isolation, inactive exclusion, scoped cursors, live receipt and audit checks, and issuance restrictions.
- `grant directory and regional triage use live scoped permissions; missing gas stays unknown` covers the real visitor issue, entry and revoke cycle, pagination and history. The independent test `an advertised capability must authorize its documented command` also passes with the original visitor template.

The full `npm test` passed 118 tests with the same shim. This workspace used its bundled Node binary and the installed npm CLI with offline mode and the update notifier disabled. An initial npm invocation attempted its default registry update check. Resolution failed with `ENOTFOUND` and the verified run used offline settings.

```sh
mkdir -p .pf01-tmp/bin
ln -sfn "$PWD/../reference/runner/node" .pf01-tmp/bin/node
PATH="$PWD/.pf01-tmp/bin:$PATH" OPENSSL_CONF=/dev/null TMPDIR="$PWD/.pf01-tmp" \
  npm_config_cache="$PWD/.pf01-tmp/npm-cache" npm_config_script_shell=/bin/sh \
  npm_config_offline=true npm_config_update_notifier=false \
  NODE_OPTIONS="--import=$PWD/scripts/local-test-http.mjs" \
  ../reference/runner/node /opt/homebrew/lib/node_modules/npm/bin/npm-cli.js test
```

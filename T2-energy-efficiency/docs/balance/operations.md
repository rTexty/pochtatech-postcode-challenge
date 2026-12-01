# Local operation and recovery

Use a supported Node release with node:sqlite (22.13 or later). The backend has no npm runtime dependencies. Start in the checkout root. The default local fixture includes fictional accounts, measured and unmeasured assets, period snapshots, and replay evidence. The organizer supplied no T2 operational dataset.

```sh
umask 077
BALANCE_MODE=demo BALANCE_DB="$PWD/var/training.sqlite" node src/server.js
```

For an empty operational database, start with a dedicated directory owned by the service account. Each database persists its mode. Reopening it in the opposite mode fails. The server binds to loopback port 7302 by default. Set BALANCE_HOST and BALANCE_PORT to override. Put TLS and request limits on the authenticated reverse proxy for a shared installation. Run one writer application per local SQLite database. A protected filesystem must contain the database and snapshots.

```sh
export BALANCE_DB="$PWD/var/operations.sqlite"
BALANCE_MODE=operational node src/server.js
```

In a second terminal using the same BALANCE_DB, supply BALANCE_USER_PASSWORD through your secret manager or a hidden shell prompt. Create each named employee individually. This offline tool needs local DB ownership and binds every listed capability to REGION. Example role assignments:

```sh
node scripts/provision-user.js east-operations 'East Operations' operations east branch.read meter.manage account.create reading.submit work.schedule
node scripts/provision-user.js east-regional 'East Regional' regional east branch.read network.read planning.read planning.write
unset BALANCE_USER_PASSWORD
```

Use a distinct password and identity for each operator. Provision finance.propose, finance.approve and finance.post to separate employees. Use independent config.write and config.publish identities according to your regional policy. Publish dated branch and work types through /api/config, create branches and accounts, register meters and their opening segments, then enter readings and invoices. Individual imports have a preview, a digest and a separate commit.

## Backup and recovery

```sh
umask 077
mkdir -p var/backups
node scripts/database-copy.js "$BALANCE_DB" var/backups/snapshot-001.sqlite
node scripts/database-copy.js var/backups/snapshot-001.sqlite var/recovered-001.sqlite --restore
BALANCE_MODE=operational BALANCE_DB="$PWD/var/recovered-001.sqlite" BALANCE_PORT=7310 node src/server.js
```

Each copy reads a SQLite snapshot including committed WAL records, verifies database and foreign-key integrity, and publishes a mode-0600 file under a new name. Reports, evidence bytes, application entities and audit history reside in SQLite. Back up configuration and local model installations separately. To cut over, stop the old writer, select the verified recovered file and start one writer. The --restore option revokes all restored login sessions before publishing the recovered image. Reconcile identity and grant changes since the snapshot before reopening access. Keep master copies encrypted off-host under your backup policy.

Use `GET /health/live` for process liveness and `GET /health/ready` for SQLite readiness. Both are outside the API prefix. The server returns a request ID in the response and writes JSON request logs in operational mode. Send SIGTERM to finish outstanding HTTP requests and close SQLite. The database can start with Ollama offline. In that state AI requests report an inference error and the accounting and field operations remain available.

Local AI needs a reachable Ollama server. The default `BALANCE_ASSISTANT_OLLAMA_BASE` is http://127.0.0.1:11434. Install `gemma4:e4b` for chat and extraction, or configure compatible local models using `BALANCE_ASSISTANT_CHAT_MODEL` and `BALANCE_ASSISTANT_EXTRACT_MODEL`. Use the authenticated assistant status operation to inspect the loaded catalog. Media and tool results are sent to the configured inference host. Apply access and retention controls to that host and to local database backups.

For scanned invoices the backend renders page one locally using the macOS system image converter or Poppler's `pdftoppm` on Linux. Install the latter on Linux to enable scanned-PDF input. Rendering has a ten-second deadline. Review remaining pages separately when a document contains more than one page. Source PDFs and confirmed invoice lines share the account's evidence trail.

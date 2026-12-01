# Balance backend engineering contract

Base: T2 reconstruction 71b52cf, descendant of accepted 8f21f0e. Preserve the existing Node ESM modular monolith, SQLite transactions, facility and account grants, integer kopecks, financial segregation and all HTTP routes. Registry, readings, invoices, work and entries stay authoritative. Synthetic weather, sensor layouts, legal tariffs and ERP acknowledgements cannot be inferred.

New operations use POST /api/balance/{stream}/{operation} with JSON body, current session cookie and CSRF header, returning {data: result} or the existing error envelope. One public endpoint group /api/balance/collaboration/external-* is token-only, authenticated by the collaboration module. No other stream has anonymous access.

Each stream exports migrate(db) and async function run({db,user,operation,body,command,refresh,signal}) from src/balance/{stream}.js. Throw notFoundError for unknown operations. refresh() rechecks session and CSRF and returns current user. For every authenticated mutation use command(allowedKeys, authorizeUser, worker), the existing atomic idempotent command helper. Worker receives existing transaction ctx; follow src/api.js for return shape. authorizeUser checks all scopes under lock, including replay. Async inference and external I/O finish outside write transactions. Test doubles only in tests. Each stream owns its tables and related modules prefixed with its name. Migrations additive, idempotent. The lead wires all modules, runs clean startup and restores backups. Each stream supplies docs/balance/{stream}.json with operation names, actual input/output fields, grants, examples, errors; test/{stream}*.test.js covers service and HTTP flow.

|Stream|Coverage and acceptance|
|---|---|
|intelligence|KF01/02, DC01, AI03. From scoped meter, invoice and contextual records calculate baselines and uncertainties, distinguish financial causes A, winter hypotheses B, investigation command, facility twin and comparison, role-specific access.|
|planning|KF03/04, DC02. Replay versioned tariff/rights, compare budgets and capacities, actual optimized interventions, multi-wave investment verification. C.|
|reference|KF05/DC03. Typed definitions and semantic roles, unit validation, read-only impact on real data, versioned explicit publication, historical reproduction. D.|
|collaboration|DC04, operational/external stakeholder cases and investment decisions. Token-scoped evidence, work, independent review, actual verification, financial preparation. G.|
|assistant|AG01, AI01/02. Bounded typed tools, actual inference via installed local Ollama, verified human confirmation, actual OCR/document/audio, validation, evidence and persistent trace. E/F.|

Shared example: a regional engineer sees rising heating bills, compares the authorized buildings, checks a winter consumption drop, simulates a constrained plan and prepares an investigation. Reading evidence survives human verification. A contractor sees only the invited case. A finance reviewer works through the existing independent adjustment API.

# PostCode Challenge 2.0 — T1/T2/T3 implementations

This repository mirrors the three local hackathon implementations prepared for the PostCode Challenge by Pochtatech 2.0.

| Track | Folder | Local launch |
|---|---|---|
| T1 — outbound mail automation | `T1-outbound-mail/` | `cd T1-outbound-mail && npm start`, then open `http://127.0.0.1:7301` |
| T2 — branch energy efficiency | `T2-energy-efficiency/` | `cd T2-energy-efficiency && npm start`, then open `http://127.0.0.1:7302` |
| T3 — Почта Премиум | `T3-premium/application/` | `cd T3-premium/application && npm start`, then open `http://127.0.0.1:7303/ecosystem/` |

Requirements: Node.js 22.13 or newer. The demos use local SQLite databases and synthetic/fictional data. No external service keys are required.

Original source archives are preserved in `archives/`.

## Important hosting boundary

These are server-rendered interactive demos with local Node.js APIs and SQLite persistence. GitHub Pages can host only the static demonstration pages in the `gh-pages` branch; it cannot execute the Node.js backends. The public Pages site is therefore a static demo/landing experience with videos, documents, screenshots and static UI shells, not a replacement for the local interactive MVP.

## Hackathon submission authority

The authoritative hackathon code repositories are the separate Codenrock GitLab repositories issued by the platform. This GitHub repository is a public mirror/demo surface, not a substitute for those official repositories.

# Software Factory — Distinct Branding, Upstream Licenses & Trademark Notices (`E-8`)

## 1. Distinct Product Branding

Deployments of **Software Factory** MUST maintain clear visual and naming separation from upstream
open-source projects and third-party AI/platform vendors:

1. **Product Name:** Present the deployment as **Software Factory** (or `<Organization> Software Factory`, e.g., `Example Org Software Factory`) in UI titles, CLI help output, operator docs, and webhook user-agent headers (`SoftwareFactory-Coordinator/<version>`).
2. **Visual Identity:** Use the organization's or Software Factory's distinct icons, color palette, and login banner — do **not** reuse upstream T3 Code logos or third-party AI provider brand marks as the primary application logo.
3. **Host & Package Identifiers:** Use deployment-owned hostnames (e.g., `factory.example.org`), service unit names (`software-factory-coordinator.service`, `software-factory-worker.service`), and storage directories (`/var/lib/factory`, `/etc/factory`).
4. **Clean-Room Configs:** Never embed founding-team hostnames, private repository names, or developer workstation paths in deployment manifests, BOMs, or operator runbooks.

## 2. Upstream Open-Source License Attributions

Software Factory builds upon upstream open-source runtime and library components. Deployments MUST
retain upstream copyright notices and license texts in distributed server/web bundles (`pnpm run licenses:sync`):

| Component / Ecosystem                                               | License                                                                     | Role in Deployment                                                                        |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Upstream T3 Code runtime & contracts                                | MIT (retain upstream `LICENSE` and `NOTICE` files)                          | Base orchestration, SQLite persistence primitives, provider adapters, and web shell       |
| Effect (`effect`, `@effect/platform-node`)                          | MIT                                                                         | Typed effect runtime, SQLite migrator, HTTP/WS services                                   |
| Node.js (`26.13.1`)                                                 | MIT (with bundled V8/OpenSSL/SQLite public-domain & BSD/Apache-2.0 notices) | Coordinator & worker runtime                                                              |
| SQLite 3                                                            | Public Domain                                                               | Embedded transactional coordinator ledger                                                 |
| React / Vite+ / TanStack Router                                     | MIT                                                                         | Web Console UI & build tooling                                                            |
| Playwright Core (`playwright-core`)                                 | Apache-2.0                                                                  | Browser verification workers                                                              |
| `agent-device`                                                      | MIT / Apache-2.0 (per package license)                                      | Mobile simulator/emulator verification bridge                                             |
| MinIO / Caddy / NGINX / Keycloak (optional Team BOM infrastructure) | AGPL-3.0 / Apache-2.0 / BSD-2-Clause                                        | External operator-managed infrastructure; not statically linked into coordinator binaries |

## 3. Third-Party Trademark Notices

All third-party product names, logos, and brands referenced in provider qualification matrices (`E-13`)
and deployment guides are the property of their respective owners and are used strictly for
factual interoperability identification:

- **Anthropic** and **Claude / Claude Code** are trademarks of Anthropic, PBC.
- **OpenAI** and **Codex** are trademarks of OpenAI, Inc.
- **xAI / SpaceXSI** and **Grok / Grok Build** are trademarks of xAI Corp. / affiliated entities.
- **Meta** and **Muse Code** are trademarks of Meta Platforms, Inc.
- **Google**, **Gemini**, **Google Antigravity**, and **Android** are trademarks of Google LLC.
- **Apple**, **macOS**, **iOS**, and **Xcode** are trademarks of Apple Inc.
- **Microsoft**, **Windows**, and **Entra ID** are trademarks of Microsoft Corporation.
- **Amazon S3** and **AWS** are trademarks of Amazon Web Services, Inc.

Mention of a provider family or operating system in the BOM or compatibility matrix does not imply
endorsement or partnership by that trademark holder. Every deployment organization independently
decides which provider families and platforms to enroll and enable.

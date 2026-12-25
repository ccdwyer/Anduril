# Anduril

Anduril is a software factory for shipping code with coding agents. It is this repository's product name. The workspace is a fork of [T3 Code](https://github.com/pingdotgg/t3code) (`@t3tools/monorepo`): a local server that drives the agent CLIs already signed in on the machine, and web, desktop, and mobile clients that talk to that server.

The factory is the layer on top of that control plane. A person describes a change, or an intake source opens one. Anduril turns the accepted brief into a versioned workflow run, builds it in an isolated Git worktree, checks the result, publishes a preview, and can open or merge a pull request after a release decision. The packaged desktop app includes Factory. On a standalone server, choose **Turn on building and web checks** on the welcome page or in **Computer setup**. See [Web checks](docs/user/cli.md#web-checks) for terminal alternatives and administrator settings.

[Get started with Anduril](docs/user/install.md) by opening a team invitation or building from source. There are no downloadable releases yet. The command is `anduril`. The workspace still uses the internal package name `t3` and the `@t3tools` library scope.

## Set up your team without a terminal

Choose one computer to coordinate work. In Anduril, use **Set up a team project → Choose folder**, take ownership on the Board and select **Invite a teammate**. People join in a browser. Keep the coordinator running.

On each computer that will write code, choose **Add project** and select a local copy. **Computer setup** checks Git, shows which agents need installation or sign-in, and offers to install supported project packages. You can reopen it from the Board or **Settings → Sharing & access**.

To share work across Macs, Linux PCs and Windows PCs, open **Team request → Team projects → Link a computer** on the coordinator. Choose which project copies the team may use. Teammates describe a change, review the suggested projects and start one agent per selected project. The coordinator picks available computers. Each agent works in a separate Git worktree for review.

[Follow the desktop setup guide](docs/factory/team-setup.md) for invitations, computer pairing, permissions and your first request.

## Contents

- [What the factory does](#what-the-factory-does)
- [Architecture](#architecture)
- [Repository layout](#repository-layout)
- [Key concepts](#key-concepts)
- [Prerequisites and setup](#prerequisites-and-setup)
- [Environment](#environment)
  - [Running beside T3 Code](#running-beside-t3-code)
- [Running locally](#running-locally)
- [Verifiers](#verifiers)
- [Testing and quality gates](#testing-and-quality-gates)
- [Configuration and deployment](#configuration-and-deployment)
- [Current status](#current-status)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [Security](#security)
- [License and trademarks](#license-and-trademarks)
- [Acknowledgements](#acknowledgements)

## What the factory does

A factory project has an owner, a repository binding, a published workflow, and the people allowed to submit work. The usual path for a product change is:

1. **Open a request.** On the Board, **New request** opens **Plan a change** in a saved chat and does not send a provider message by itself. The request id is the chat's thread id.
2. **Ideate.** The ideation session moves through `discuss`, `feasibility`, `plan`, `draft`, `spec_review`, `revise`, and `ready_for_build`. The guided form asks its own questions and writes the brief from the answers; no agent runs in this step. Questions are for the product owner or for an engineer. A short path is available only when the session offers one. Screenshot marks can be attached to a reviewed build.
3. **Answer, or let a mode answer.** **YEET** fills open product questions that already have a recommended answer. Only the ideation session owner can turn YEET on or off. **YOLO** fills engineer questions (using the recommendation, or a recorded fallback when the question is not a setup question), routine product questions, and, after an hour, owner-decides product questions that have a recommendation. YOLO also accepts open engineer notes, and after five minutes in `revise` it can accept the revised draft. Visible-text and `edit-*` questions are left for a person. Turning a mode off leaves the "built in YOLO" or "built in YEET" mark in place once a build stage has recorded it. Neither mode approves a release, skips a verifier, or merges a pull request.
4. **Queue the work.** **Queue this work** submits the frozen brief through manual intake (`factory.intake.manual`). The same unchanged submission keeps the same work item. Sentry, Bugsnag, and other intake plugins can open work items without that chat. The outbox starts the project's published intake workflow. The reserved default is `factory.intake.triage`: a build step and an owner release gate.
5. **Run the workflow.** The SQL interpreter (`FactoryWorkflowInterpreter`) executes the published graph on one coordinator. Builder and reviewer steps run on a leased Git worktree through `ProviderMeteredDispatcher`. Live provider turns require the server and project build switches or an explicit server override. Usage is metered against project budgets. A person can steer a running request; a material steer advances the intent revision and invalidates evidence for the old revision.
6. **Verify.** When verifiers are enabled, each platform plugin checks the candidate at the reviewed commit against the frozen criteria and stores artifacts and a verdict. A candidate without matching proof cannot be approved for delivery.
7. **Preview.** A verified web build can be staged for an HTTP preview. Device installs go through the EAS preview transport and, when a link is issued, `GET /api/factory/mobile-install/<token>`. The iOS and Android verifier plugins do not use EAS credentials.
8. **Deliver.** A person who meets the release gate (`gate_approver` or stronger, on the workflow's `review` / `release` gate) approves the candidate. `GitHubPrDeliveryService` can open the pull request, wait for review and CI, and squash-merge. Repeating the same delivery returns the existing result. **Revert** is a separate checked operation: a stale merge is refused, and a conflicting tree is parked as `conflict_parked`.

The Board, Team, Designer, Needs you, and run inspector are the web surfaces for that loop. See [team setup](docs/factory/team-setup.md) and [visual workflows](docs/factory/visual-workflows.md).

## Architecture

Clients share `@t3tools/client-runtime` and the wire contracts in `@t3tools/contracts`. They connect to one `anduril` server over HTTP and WebSocket. The server runs provider CLIs as the OS user it is started as. Factory services are Effect layers in that same process, gated by `ANDURIL_FACTORY`. SQLite (`statev2.sqlite`) is the default store for membership, interpreter checkpoints, leases, and the accounting ledger. PostgreSQL, NATS, Redis, and an object store are optional and do not replace the coordinator.

```mermaid
flowchart TB
  subgraph clients [Clients]
    web["apps/web"]
    desktop["apps/desktop"]
    mobile["apps/mobile"]
    nitro["apps/mobile-nitro"]
  end

  contracts["packages/contracts"]
  clientRuntime["packages/client-runtime"]

  subgraph server [apps/server]
    orch["Orchestrator and provider sessions"]
    factory["Factory services when ANDURIL_FACTORY=1"]
  end

  subgraph plane [Factory on the coordinator]
    intake["Intake, inbox, ideation"]
    workflows["Authoring and SQL interpreter"]
    execution["Execution, worktrees, leases"]
    verify["Verifiers and evidence"]
    preview["Web and EAS preview"]
    delivery["Pull request delivery and revert"]
  end

  providers["Provider CLIs"]
  git["Git worktrees and GitHub"]
  optional["Optional Postgres, NATS, Redis, object store, SFU"]

  web --> orch
  desktop --> orch
  mobile --> orch
  nitro --> orch
  web --- clientRuntime
  mobile --- clientRuntime
  nitro --- clientRuntime
  clientRuntime --- contracts
  orch --- contracts
  orch --> factory
  factory --> intake --> workflows --> execution --> verify --> preview --> delivery
  execution --> providers
  execution --> git
  delivery --> git
  factory -.-> optional
```

The interpreter is the workflow runtime for this release. A second coordinator does not take over a live run. Optional queue, event, and snapshot services are described in [Operating the distributed Factory](docs/factory/distributed-architecture.md) and [the workflow runtime decision](docs/factory/workflow-runtime-decision.md).

Control-plane providers with adapters in this repo include Claude Code, Codex, Cursor, OpenCode, Grok, Antigravity, Kiro, Pi, Muse Code, fx, GitHub Copilot, and ACP agents. The factory qualification matrix names Claude Code, Codex, Grok Build, Muse Code, and Gemini. See [Providers](docs/internals/03_providers.md).

## Repository layout

| Path                                                           | What it is                                                                                                                         |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server`                                                  | The `anduril` server and CLI. Factory implementation is `apps/server/src/factory`. Default listen port is `3773` (`DEFAULT_PORT`). |
| `apps/web`                                                     | Vite React client. Factory UI is `apps/web/src/factory`. The document title is Anduril.                                            |
| `apps/desktop`                                                 | Electron shell around the web app and the server runner.                                                                           |
| `apps/mobile`                                                  | Expo React Native client, branded Anduril, Anduril Dev, and Anduril Preview.                                                       |
| `apps/mobile-nitro`                                            | Trial Nitro UI port of the mobile client. Its own README still titles the trial as T3 Code on Nitro UI.                            |
| `apps/marketing`                                               | Astro marketing site.                                                                                                              |
| `apps/docs`                                                    | Blume docs package (`@t3tools/docs`) consumed by marketing.                                                                        |
| `packages/contracts`                                           | Effect Schema wire contracts, including factory RPC.                                                                               |
| `packages/client-runtime`                                      | Connection and domain state shared by web and mobile.                                                                              |
| `packages/shared`                                              | Shared runtime helpers, including factory submission and activity helpers.                                                         |
| `packages/factory-intake-sdk`                                  | Contract for an intake plugin that lives outside the server.                                                                       |
| `packages/provider-*`, `effect-acp`, `effect-codex-app-server` | Provider adapters.                                                                                                                 |
| `packages/source-control-*`                                    | Git hosting adapters (GitHub, GitLab, Bitbucket, Azure DevOps, Forgejo, GitCafe, Cursor Origin, TanStack Source).                  |
| `packages/secret-provider-*`                                   | Secret provider adapters, including 1Password.                                                                                     |
| `packages/issue-tracker-*`                                     | Linear and Jira.                                                                                                                   |
| `packages/ssh`, `packages/tailscale`                           | SSH askpass helper and Tailscale status.                                                                                           |
| `docs/`                                                        | User guides, internals, operations, and [factory docs](docs/factory/README.md).                                                    |
| `infra/factory`                                                | Optional Docker Compose stack: PostgreSQL, NATS, Redis, SeaweedFS, OpenTelemetry, Grafana, and an optional MediaMTX profile.       |
| `infra/relay`                                                  | T3 Connect relay deployment.                                                                                                       |
| `scripts/factory`                                              | Operator scripts: B2 installer, worker enrollment, distributed worker, drills, and qualification harnesses.                        |
| `evals/`                                                       | Paid-model evals for agent-facing text. CI runs graders and typecheck only.                                                        |
| `examples/factory-intake-sample-plugin`                        | Sample intake plugin that imports only `@t3tools/factory-intake-sdk`.                                                              |
| `deploy/factory`                                               | Solo and team bills of materials, plus branding and upstream-license rules.                                                        |
| `native/`                                                      | Rust and C helpers for the control plane: resource monitor, Ghostty terminal, browser secret, Linux window capture, Apple speech.  |
| `.repos/`                                                      | Vendored read-only references. Do not edit or import them.                                                                         |

### Factory modules on the server

`apps/server/src/factory` is the factory. The web tree under `apps/web/src/factory` mirrors the same domains for the Board, Designer, inbox, steering composer, and settings.

| Directory                                 | Role                                                                        |
| ----------------------------------------- | --------------------------------------------------------------------------- |
| `intake`                                  | Work items, manual push, webhooks, pollers.                                 |
| `ideation`                                | PM sessions, guided form, YOLO and YEET.                                    |
| `inbox`                                   | Needs-you projection and digests.                                           |
| `authoring`                               | Workflow drafts, validation, dry run, publish, rollback.                    |
| `workflows`                               | Child calls, composition, pilot workflow definitions.                       |
| `interpreter`                             | SQL-backed graph interpreter and control flow.                              |
| `execution`                               | Provider dispatch, worktrees, PR delivery, revert, acceptance suites.       |
| `steering`                                | Mid-run send, stop, escalate, drain, and freeze.                            |
| `verification`, `b2`, `plugins/verifiers` | Verifier pipeline and the web, iOS, and Android plugins.                    |
| `evidence`                                | Artifacts, verdicts, decisions, and proof checks.                           |
| `preview`                                 | Web staging and EAS preview transports.                                     |
| `mobileDelivery`                          | Install-link HTTP route and mobile artifacts.                               |
| `fleet`, `c1`                             | Worker registry, slots, leases, and fences.                                 |
| `distributed`                             | PostgreSQL queue cutover and remote checks, reviews, and builders.          |
| `roles`, `org`, `identity`                | Project roles, invitations, budgets, credential vault, OIDC member mapping. |
| `c2`, `d`                                 | Intake-triage runtime and declarative workflow runtime wiring.              |
| `collaboration`, `liveViewing`            | Presence, handoffs, and optional screen sharing.                            |
| `notifications`, `ops`, `e`               | Alert targets, health, audit export, backup, and retention.                 |
| `sources`, `connector`, `errorwatch`      | Source ingestion, connector hooks, and post-release error watch.            |
| `features`, `f`, `memory`, `improvement`  | Multi-ticket features, memory, and the improvement loop.                    |
| `concurrency`, `builder`                  | Overlap admission and builder session provenance.                           |

`FactoryCoordinator` records the per-request event sequence. `FactoryIngestor` maps orchestration events into that log when the factory is on. Both are wired from `apps/server/src/orchestration-v2/runtimeLayer.ts`.

## Key concepts

| Term                     | Meaning in this repo                                                                                              |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| Request                  | The PM's thread. `FactoryRequestId` is a thread id.                                                               |
| Work item                | The intake record created by a manual push or a plugin.                                                           |
| Intent revision          | Counter on the request. It advances on a material steer. Delivery and evidence are bound to it.                   |
| Run, step, attempt, turn | One workflow run, one graph node, one assignment of that node, and one provider turn inside the attempt.          |
| Workflow                 | A versioned graph (`WorkflowDefinitionV1`). Publish records a digest. Runs pin the version they started with.     |
| Dry run                  | Simulation of a draft. It does not start a provider. Publish requires a successful dry run of the saved revision. |
| Candidate                | The commit, build id, and criteria a verifier and a release decision are about.                                   |
| Evidence                 | Artifacts and verdicts for that candidate. Missing bytes block delivery even if a job was marked verified.        |
| Steering                 | A person's message into a live run: send, confirm, withdraw, clarify, stop, escalate.                             |
| Drain and freeze         | Factory control modes. A chat created while the factory is stopped cannot be queued.                              |
| Lease and fence          | A worker's claim on a step. A stale fence is rejected after reassignment.                                         |
| Fleet                    | Enrolled workers plus the in-process local coordinator worker. Slot pools are `interactive` or `headless`.        |
| Needs you                | Inbox of blocked and review items.                                                                                |
| Release gate             | The `review` node, gate id `release`. The minimum role is `gate_approver`.                                        |
| Preview                  | A verified web build served for review, or an EAS build or update for a device.                                   |

Project roles, from weaker to stronger: `pm`, `developer`, `workflow_admin`, `operator`, `gate_approver`, `owner`. A higher role is not a substitute for a missing action grant. Submission is a separate choice on the PM, or the `manage_intake` action.

## Prerequisites and setup

If someone sent you an Anduril invitation, open it in a browser. To run your own server, follow [Build from source](docs/user/install.md#build-from-source).

The development runbook is [docs/operations/00_development.md](docs/operations/00_development.md). Versions the factory bills of materials require:

| Tool    | Version in this repo                                               |
| ------- | ------------------------------------------------------------------ |
| Node.js | `26.15.1` (`engines.node` in the root `package.json`)              |
| pnpm    | `12.26.0` (`packageManager`), provided by Vite+ (`vp`)             |
| Git     | `>= 2.45` for isolated worktrees, per `deploy/factory/BOM-solo.md` |
| SQLite  | Bundled with that Node through `node:sqlite`                       |

`infra/factory/README.md` says its Compose helper runs on Node 24 or newer. The application itself is pinned to Node `26.15.1`.

Install [Vite+](https://viteplus.dev/guide/) for the `vp` command. From the cloned Anduril folder, use the Node version above and install the workspace:

```sh
curl -fsSL https://vite.plus | bash
# Windows PowerShell: irm https://vite.plus/ps1 | iex
vp i
```

On Windows, clone with long paths so `.repos/` checks out:

```powershell
git clone -c core.longpaths=true --depth 1 https://github.com/ccdwyer/Anduril.git Anduril
```

Optional tools, depending on what you run:

- **Rust** (stable) for `native/resource-monitor`. Dev starts without process telemetry if Cargo is missing.
- **Playwright Chromium**, Google Chrome or Microsoft Edge for the web verifier.
- **Docker Compose** for [infra/factory](infra/factory/README.md).
- **Xcode 16+** on macOS, `xcrun simctl`, and a WebDriverAgent (or another configured accessibility bridge) for the iOS verifier. The production preset must name a simulator UDID, of a simulator kept for verification only ([why](#devices-for-mobile-verification)).
- **Android SDK platform-tools** and a booted emulator whose serial is in the preset, for the Android verifier, kept for verification only ([why](#devices-for-mobile-verification)). `adb` is the driver that can read the screen.
- `anduril factory devices` checks these, creates the simulator and emulator, and builds WebDriverAgent ([setup from a terminal](docs/factory/setup-from-terminal.md#5-get-the-machine-ready-for-mobile-verification)).
- **EAS CLI** and `EXPO_TOKEN` only for device preview builds. Verifier child processes do not receive that token.

A factory host that runs headed browsers or simulators needs an interactive desktop session. The solo bill of materials calls for macOS 15+ or Ubuntu 24.04 / Debian 12, 4 vCPU, 8 GB RAM, and 40 GB free. Those figures are the BOM's baseline, not a measurement from this checkout.

## Environment

Local use needs no `.env` file. For [self-hosted services](docs/self-hosting.md), start with the commented [template](.env.example) and fill in your own settings in a gitignored `.env` at the repo root. Keep server secrets out of client builds.

### Running beside T3 Code

Anduril and T3 Code can be installed and run on the same machine at the same time. Neither reads, writes or connects to the other's data, ports, apps, links or settings. Anduril starts with an empty data folder and never reads, copies or migrates `~/.t3`.

|                         | T3 Code                                                           | Anduril                                                         |
| ----------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------- |
| CLI                     | `t3`                                                              | `anduril`                                                       |
| Data folder             | `~/.t3`                                                           | `~/.anduril`                                                    |
| Default port            | `3773`                                                            | `4773`                                                          |
| Tailscale Serve port    | `443`                                                             | `8443`                                                          |
| Desktop app id, scheme  | `com.t3tools.t3code`, `t3code://`                                 | `dev.anduril.app`, `anduril://`                                 |
| Mobile app ids, schemes | `com.t3tools.t3code[.dev\|.preview]`, `t3code[-dev\|-preview]://` | `dev.anduril.app[.dev\|.preview]`, `anduril[-dev\|-preview]://` |
| Boot service            | `t3code.service`, `com.t3tools.t3code.service`                    | `anduril.service`, `dev.anduril.app.service`                    |

All of these names live in [`packages/contracts/src/appIdentity.ts`](packages/contracts/src/appIdentity.ts).

**Environment variables.** Anduril ignores every `T3CODE_*` variable it inherits, so a shell set up for T3 Code cannot point it at T3 Code's data. It reads `ANDURIL_*` instead: wherever this README or the docs name a `T3CODE_X` variable for a running server, CLI, desktop app or installer, set `ANDURIL_X`. The common ones:

| Variable                                                        | Role                                                      |
| --------------------------------------------------------------- | --------------------------------------------------------- |
| `ANDURIL_HOME`                                                  | Data folder. Defaults to `~/.anduril`.                    |
| `ANDURIL_PORT`, `ANDURIL_HOST`                                  | Where the server listens. The port defaults to `4773`.    |
| `ANDURIL_LAN`                                                   | Accept connections from the local network and tailnet.    |
| `ANDURIL_NO_BROWSER`                                            | Do not open a browser on start.                           |
| `ANDURIL_LOG_LEVEL`, `ANDURIL_LOG_WS_EVENTS`                    | Logging.                                                  |
| `ANDURIL_TELEMETRY_ENABLED`                                     | Off by default. See [self-hosting](docs/self-hosting.md). |
| `ANDURIL_FEATURE_FLAGS`                                         | Feature flags.                                            |
| `ANDURIL_TAILSCALE_SERVE_PORT`                                  | Tailscale Serve HTTPS port. Defaults to `8443`.           |
| `ANDURIL_FACTORY`, `ANDURIL_FACTORY_*`                          | The factory switches listed below.                        |
| `ANDURIL_INSTALL_BIN_DIR`, `ANDURIL_VERSION`, `ANDURIL_CHANNEL` | The install scripts.                                      |
| `ANDURIL_REPOSITORY`                                            | The repository the install scripts download from.         |
| `ANDURIL_DEV_AUTH_TOKEN`                                        | Reusable dev pairing secret.                              |

The repo-root `.env` for client builds and the service launcher’s `service.env` file use internal `T3CODE_*` names. See [self-hosting](docs/self-hosting.md) for the distinction.

**Updates.** A build looks for releases only in the GitHub repository named by [`T3CODE_DESKTOP_UPDATE_REPOSITORY`](docs/self-hosting.md#your-repository) when it was made, so it never downloads a T3 Code release. A local build names none, so updates are off and links to releases, issues and docs are hidden. The install scripts use this repository. Mobile over-the-air updates are off unless `T3CODE_MOBILE_UPDATES_ENABLED=1` is set at build time, because the configured EAS project is T3 Code's.

**Hosted services.** Anduril has no default telemetry ingest, relay, hosted app or sign-in service. Each comes from an environment variable, and each feature is off until it is set. [Self-hosting](docs/self-hosting.md) lists them all.

### Control plane (from `.env.example`)

These optional build settings let the clients reach your own services. The template leaves them all disabled.

| Variable                                                                                                | Role                                                                   |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `T3CODE_CLERK_PUBLISHABLE_KEY`                                                                          | Clerk publishable key.                                                 |
| `T3CODE_CLERK_JWT_TEMPLATE`                                                                             | Clerk JWT template name (`t3-relay` in the example).                   |
| `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID`                                                                      | CLI OAuth client id.                                                   |
| `T3CODE_RELAY_URL`                                                                                      | Your own [relay address](docs/self-hosting.md). No default.            |
| `T3CODE_HOSTED_APP_URL`                                                                                 | Optional hosted app origin for CLI OAuth and hosted links. No default. |
| `T3CODE_APPLE_TEAM_ID`, `T3CODE_MACOS_PROVISIONING_PROFILE`, `T3CODE_CLERK_PASSKEY_RP_DOMAINS`          | Optional signed macOS passkey builds.                                  |
| `T3CODE_MOBILE_OTLP_TRACES_URL`, `T3CODE_MOBILE_OTLP_TRACES_DATASET`, `T3CODE_MOBILE_OTLP_TRACES_TOKEN` | Optional public mobile trace export.                                   |

Dev-only, from the [development runbook](docs/operations/00_development.md):

| Variable                                      | Role                                                                                |
| --------------------------------------------- | ----------------------------------------------------------------------------------- |
| `ANDURIL_DEV_AUTH_TOKEN`                      | Reusable dev pairing secret. Desktop and non-dev servers ignore it.                 |
| `ANDURIL_HOME`                                | State directory override. A linked worktree uses `<worktree>/.t3/userdata` instead. |
| `ANDURIL_PORT_OFFSET`, `ANDURIL_DEV_INSTANCE` | Dev port selection.                                                                 |
| `ANDURIL_DEV_SEED`                            | Set to `0` to skip seeding a worktree database.                                     |

Do not set `VITE_HTTP_URL` or `VITE_WS_URL` in dev. Vite proxies `/api`, `/ws`, `/oauth`, and `/.well-known`. Setting those variables bakes a localhost origin into the bundle.

Never point a dev server at `~/.anduril/userdata`. That directory is a live install database. Plain clones use `~/.anduril/dev`.

### Factory switches

The packaged desktop app also enables verification and supplies a web preview folder by default. Network sharing and builds start off.

| Variable                                                                                                                          | Role                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ANDURIL_FACTORY`                                                                                                                 | On by default in the packaged desktop app. Set to `1` on standalone servers.                                                                                                                                              |
| `ANDURIL_FACTORY_EXECUTION_ENABLED`                                                                                               | Unset uses the Board switches. `1` enables all projects. Other values disable all projects.                                                                                                                               |
| `ANDURIL_FACTORY_VERIFIERS_ENABLED`                                                                                               | `=1` turns on the verification pipeline.                                                                                                                                                                                  |
| `ANDURIL_FACTORY_WEB_VERIFIER`                                                                                                    | Web runs when verifiers are on, unless this is `0`.                                                                                                                                                                       |
| `ANDURIL_FACTORY_IOS_VERIFIER`                                                                                                    | `=1` required for the iOS runner.                                                                                                                                                                                         |
| `ANDURIL_FACTORY_ANDROID_VERIFIER`                                                                                                | `=1` required for the Android runner.                                                                                                                                                                                     |
| `ANDURIL_FACTORY_WEB_PREVIEW_DIR`                                                                                                 | Directory for staged verified web builds.                                                                                                                                                                                 |
| `ANDURIL_FACTORY_EAS_PROJECT_ID`, `ANDURIL_FACTORY_EAS_PROJECT_DIR`, `ANDURIL_FACTORY_EAS_CHANNEL`, `ANDURIL_FACTORY_EAS_PROFILE` | EAS preview project, directory, channel, and profile.                                                                                                                                                                     |
| `EXPO_TOKEN`                                                                                                                      | Token for the EAS transport. Stripped from verifier child environments.                                                                                                                                                   |
| `ANDURIL_FACTORY_INITIAL_OWNER_SUBJECT`                                                                                           | Pre-assign the first owner. A shared subject such as `administrative-bootstrap` is refused.                                                                                                                               |
| `ANDURIL_FACTORY_MEMBER_PROVIDERS`                                                                                                | JSON array pinning a provider instance to a project, actor, and provider family. Empty or malformed JSON denies metered dispatch.                                                                                         |
| `ANDURIL_FACTORY_NOTIFICATION_TARGETS_JSON`                                                                                       | JSON array of server-managed notification destinations.                                                                                                                                                                   |
| `ANDURIL_FACTORY_OIDC`                                                                                                            | JSON OIDC client: issuer, client id, endpoints, redirect URI, JWKS, and `members` mapping subject to factory actor. The team BOM's `FACTORY_OIDC_*` names are a different prefix and are not what `MemberIdentity` reads. |
| `ANDURIL_FACTORY_QUEUE_POSTGRES_URL`                                                                                              | Dedicated PostgreSQL URL for the job queue. Cutover is one way. See the distributed architecture doc before setting it.                                                                                                   |
| `ANDURIL_FACTORY_NATS_URL`, `ANDURIL_FACTORY_NATS_TOKEN`                                                                          | Optional JetStream for `factory.jobs.*`.                                                                                                                                                                                  |
| `ANDURIL_FACTORY_REDIS_URL`                                                                                                       | Optional presence cache. Membership stays in SQLite.                                                                                                                                                                      |
| `ANDURIL_FACTORY_SNAPSHOT_S3`                                                                                                     | JSON for a private S3-compatible snapshot bucket.                                                                                                                                                                         |
| `ANDURIL_FACTORY_WORKSPACE_CLEANUP`                                                                                               | `=1` removes finished clean worktrees.                                                                                                                                                                                    |
| `ANDURIL_FACTORY_WORKSPACE_CLEANUP_GRACE_HOURS`                                                                                   | Hours before that cleanup. Default 24.                                                                                                                                                                                    |
| `ANDURIL_FACTORY_REMOTE_CHECKS`                                                                                                   | JSON routes for pinned remote check scripts.                                                                                                                                                                              |
| `FACTORY_WORKER_SIGNING_SECRET`                                                                                                   | Optional HMAC for worker enrollment. Otherwise the coordinator keeps a key in its state directory.                                                                                                                        |
| `FACTORY_WORKER_MANIFEST`                                                                                                         | Path to a preconfigured worker manifest.                                                                                                                                                                                  |
| `FACTORY_LIVE_SFU_URL`, `FACTORY_LIVE_SFU_TOKEN`                                                                                  | Optional WHIP/WHEP screen-sharing signaling.                                                                                                                                                                              |
| `T3_FACTORY_STATE_DIR`                                                                                                            | Coordinator state root override.                                                                                                                                                                                          |
| `T3_FACTORY_VAULT_MASTER_KEY_HEX`                                                                                                 | 64 hex characters for the file credential vault.                                                                                                                                                                          |
| `T3_FACTORY_AUDIT_HMAC_KEY`                                                                                                       | HMAC key for the audit hash chain.                                                                                                                                                                                        |
| `T3_FACTORY_CREDENTIAL_FINGERPRINT_KEY`                                                                                           | HMAC key for credential fingerprints.                                                                                                                                                                                     |
| `T3_FACTORY_SECRETS_DIR`                                                                                                          | Required before `file:` secret references are accepted.                                                                                                                                                                   |

`infra/factory` can write `.state/app.env` with the queue, NATS, Redis, S3, and metrics settings. Load that file only when you intend the PostgreSQL cutover. The Compose README explains the backup and one-way consequences.

## Running locally

### Server and web

From the repository root, after `vp i`:

```sh
vp run dev
```

That starts the server and the web app together. The dev runner binds the server at `13773` and the web app at `5733` on loopback, and shifts both if those ports are taken. Read the actual ports and the pairing URL from the `[dev-runner]` lines. A new browser has to open that pairing URL. The bare origin does not authenticate it.

Other entry points:

```sh
vp run dev:server
vp run dev:web
vp run dev:desktop
vp run dev:marketing
vp run dev --share
```

`vp run dev --share` exposes the web port over Tailscale and prints a pairing URL. Root `npm run dev` calls the same dev runner.

For a first web project, open the server’s pairing link and choose **Turn on building and web checks**. If you chose a folder first, the same button is in **Computer setup**. A background service restarts automatically. For a terminal server, stop it, start it with the same command and refresh the page. Restarting stops running agent turns. Installing a browser and authorizing paid work are separate decisions.

From a terminal, you can instead use `anduril up --web-checks` for the background service or `anduril serve --web-checks` for one session. After you use the button, `anduril up --no-web-checks` leaves building on. To disable Factory completely, set `T3CODE_FACTORY=0` in the service’s `service.env` or `ANDURIL_FACTORY=0` in the terminal environment, then restart. See [terminal setup](docs/factory/setup-from-terminal.md).

Choose **Set up a team project → Choose folder** and select a trusted project folder. If it has no Git history yet, **Save a first version** on the Board creates it. A project with a root `build.mjs` that writes the site to `dist` works without a package manager. Finish **Computer setup**, claim ownership and follow **Project setup** on the Board. Publish the recommended workflow, choose a model and switch on builds only when you are ready to pay for agent work. A local Git remote works for review without publishing.

Choose **New request**, describe a visible change and confirm the exact text. **Accept and queue** starts the build. In **Review build**, check the result and evidence. Under **Decisions**, explain your choice to enable approval or rejection. A preview folder is optional for this review.

For a development server with explicit settings:

```sh
export ANDURIL_FACTORY=1
export ANDURIL_FACTORY_EXECUTION_ENABLED=1
export ANDURIL_FACTORY_VERIFIERS_ENABLED=1
vp run dev
```

Add `ANDURIL_FACTORY_IOS_VERIFIER=1` or `ANDURIL_FACTORY_ANDROID_VERIFIER=1` only on a host that can actually run that verifier. Open the printed pairing URL, then **Open Factory workspace**. On a server with no members and no pre-assigned owner, the browser that opened the startup link can **Become the first owner of this project** once. After that, owners invite people from **Team**. The steps are in [team setup](docs/factory/team-setup.md).

`Replay (dev)` is registered by `vp run dev` so a thread can stream a recorded transcript without a paid model. Factory execution still needs a real provider when you want a live builder turn.

### Desktop, mobile, and the Nitro trial

Desktop development is `vp run dev:desktop`. Unsigned installers are `vp run dist:desktop:dmg`, `vp run dist:desktop:linux`, and `vp run dist:desktop:win`, with prerequisites in the [development runbook](docs/operations/00_development.md#desktop-artifacts).

For the Expo app, from a booted simulator or a connected device, the mobile README says:

```sh
vp run mobile:install ios [simulator-udid]
# or: vp run mobile:install android [emulator-or-phone-serial]
vp run dev:client
```

Details, variants, and why Expo Go is not supported: [apps/mobile/README.md](apps/mobile/README.md). The Nitro trial's build and run steps are in [apps/mobile-nitro/README.md](apps/mobile-nitro/README.md).

### Optional Compose stack

From `infra/factory`, on one trusted Linux or macOS host:

```sh
node verify.mjs
node bootstrap.mjs
docker compose up -d
docker compose ps -a
```

Expect healthy PostgreSQL, Redis, and NATS, and a finished `init-stream` reporting `FACTORY_JOBS is ready`. Host ports are loopback only:

| Port  | Service                                 |
| ----- | --------------------------------------- |
| 15432 | PostgreSQL, role `factory_queue`        |
| 14222 | NATS JetStream                          |
| 16379 | Redis presence cache                    |
| 19000 | SeaweedFS S3 bucket `factory-artifacts` |
| 14318 | OTLP HTTP metrics                       |
| 13000 | Grafana, dashboard **Factory queue**    |

`docker compose --profile sfu up -d` adds same-host screen sharing on `127.0.0.1:18889`. Do not publish these ports. The stack is one instance of each service and has no replicated failover. Full steps: [infra/factory/README.md](infra/factory/README.md).

## Verifiers

Plugins live in `apps/server/src/factory/plugins/verifiers`. A project owner binds a preset in the Board. The server flags above have to be on as well. Enabling the server flag does not configure a project, and enabling a project preset does nothing while the server flag is off.

Verifier child processes keep a small environment (`PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`, `TZ`, `NODE_ENV`, `TERM`). Publication tokens, including `EXPO_TOKEN`, are removed. Mobile builds may also see `ANDROID_HOME`, `ANDROID_SDK_ROOT`, `JAVA_HOME`, and `DEVELOPER_DIR`.

### Web (`factory.verifier.web`, 1.0.0)

Capabilities: `browser.chromium`, `evidence.write`. The runner checks the git revision and a content-addressed build id, serves the candidate output on `127.0.0.1` with an ephemeral port, and drives the page. The production driver is Playwright Chromium. Preset fields include `buildCommand`, `previewCommand`, and `targetUrl`. Reference preset: [docs/factory/b2/presets/react-web-vite.preset.json](docs/factory/b2/presets/react-web-vite.preset.json).

Board setup looks for a root `package.json` build script or a root `build.mjs`. With a `package-lock.json`, the suggested command installs locked dependencies before building. Linux workers use Chromium under a display such as Xvfb ([docs/factory/c1/linux-web-worker.md](docs/factory/c1/linux-web-worker.md)). A Windows browser worker is documented in [docs/factory/e/platforms/windows-worker.md](docs/factory/e/platforms/windows-worker.md). The compatibility matrix still marks Windows untested.

### iOS (`factory.verifier.ios`, 1.2.0)

Capabilities: `ios.simulator`, `evidence.write`. This plugin builds a local simulator `.app` at the pinned commit. It does not hold EAS or publication credentials. The preset requires a bundle id, link schemes, and, for a production binding, `simulatorUdid`. The driver is `xcrun simctl` (`boot`, `install`, `launch`, screenshot). Inspecting the UI needs an accessibility bridge: WebDriverAgent on `127.0.0.1` at the preset's `wdaPort`, or a configured `agent-device` or `ax_cli` path. The Board's mobile verifier form asks for the UDID. `wdaPort` stays in the preset JSON. Reference preset: [docs/factory/b2/presets/expo-ios-blank.preset.json](docs/factory/b2/presets/expo-ios-blank.preset.json).

### Android (`factory.verifier.android`, 1.2.0)

Capabilities: `android.emulator`, `evidence.write`. The plugin checks an APK digest (`android-apk-build:<24 hex chars>`), installs on the preset's emulator serial, and reads the UI with `adb` (`dumpsys`, `screencap`, UIAutomator, `KEYCODE_BACK`). The preset must name `emulatorSerial` or `deviceId`. There is no default device.

The preset may say `emulatorDriver: "agent_device"`. That driver cannot read the screen yet, so a run with it blocks without checking anything; use `adb`. `agent-device` `0.21.41` is a `scripts` dependency and is named in the team BOM. It is not a working Android screen reader in `AndroidEmulatorDriver`. Guide: [docs/factory/e/platforms/android-verifier.md](docs/factory/e/platforms/android-verifier.md). That guide's external gate for a real booted emulator is still `PENDING_EXTERNAL`.

### Devices for mobile verification

The iOS and Android verifiers each need a simulator or emulator that is used for nothing else. Do not open it in T3 Code's Device panel, and do not use it for your own work:

- Before it checks anything, the verifier resets the app (`resetMode`: reinstall it, clear its data, or erase the whole simulator) and launches it at the screen under test. On a shared device that wipes what a person was doing, and their taps can change the screen while the verifier reads it.
- On Android, the Device panel's snapshot helper keeps a UI Automator session open after it has driven the emulator. Android allows only one, so the verifier could not read the screen. When it finds the helper running, the run blocks and says to close the panel or give the verifier its own emulator; the verifier never stops the helper itself.

Create a device for verification, for example `xcrun simctl create anduril-verify "iPhone 17 Pro"` or a new AVD, and put it in the preset: its UDID and `simulatorDeviceName`, or its serial and `emulatorAvdName`. With the name set, the verifier first checks that the device is that one and touches nothing otherwise. The [mobile live check](apps/server/scripts/mobile-live-check/README.md) works this way: it creates its own devices and deletes them when it ends.

Mobile builds keep Gradle, CocoaPods, npm, pnpm, Swift packages and Node downloads in `<base dir>/caches/verifier-mobile-builds`, one folder per project, never in your own home folder. It also keeps the last build the verifier made for each project and platform: verifying the same head with the same build settings reuses it, after checking it is byte for byte what the verifier made, and the verdict's build recipe records the reuse. The cache can be deleted at any time; the next build fills it again.

A mobile preset builds with a command or with the built-in Expo recipe, which runs prebuild, CocoaPods and `xcodebuild` or Gradle itself. The verifier restores dependencies from the lockfile first and runs only the install scripts the repository allows. The [preset reference](docs/factory/b2/presets/README.md#mobile-build-fields) lists what runs and the build fields. Each build's whole log, with secrets removed, is attached to its verdicts.

iOS verdicts do not satisfy Android criteria, and Android verdicts do not satisfy iOS criteria.

### EAS previews

`LiveEasPreviewTransport` runs the `eas` CLI for device or update previews. Configure `ANDURIL_FACTORY_EAS_PROJECT_ID`, `ANDURIL_FACTORY_EAS_PROJECT_DIR`, and optionally the channel and profile. `EXPO_TOKEN` is read for that outbound call. A profile used for device builds needs `developmentClient: true` and `distribution: "internal"`. For `apps/mobile`, the transport's error text names `preview:dev` as a profile that meets that shape. Simulator `.app` verification and EAS device preview are different paths.

## Testing and quality gates

Day-to-day tasks go through `vp`. There is no separate `integration` script. Factory integration coverage is the two acceptance files below, plus the unit and browser tests next to the modules.

Run the focused check before pushing. It formats, lints, runs knip, checks i18n catalogs, typechecks affected packages, and runs nearby tests:

```sh
vp run check:changed
```

| Gate                           | Command                                                         |
| ------------------------------ | --------------------------------------------------------------- |
| Format                         | `vp fmt` or `vp fmt --check`                                    |
| Lint                           | `vp lint`                                                       |
| Typecheck                      | `vp run typecheck` or `vp run tc`                               |
| Knip                           | `vp run knip`, `vp run knip:check`, or `vp run knip:production` |
| Unit tests, one file or a list | `vp test run <files>`                                           |
| Unit tests, whole workspace    | `vp run test`                                                   |
| Changed-branch CI parity       | `vp run check:changed`                                          |
| Mobile native static check     | `vp run lint:mobile`                                            |
| i18n catalogs                  | `vp run i18n:check`                                             |
| Web scenarios                  | `vp run scenarios:prove`                                        |

`vp run test`, `vp run typecheck`, and `vp check` are the full-workspace commands. CI runs those. While iterating, prefer `vp test run` on the files you touched. Add `-t "<name>"` to filter a large file.

### Execution acceptance, T1–T6

`apps/server/src/factory/execution/ExecutionAcceptanceT1toT6.test.ts` is an in-process suite. It uses disposable Git repositories, file or memory SQLite, the production gateways, and a deterministic in-process web driver. Provider turns and GitHub are test doubles. It does not launch Playwright, a simulator, or an emulator.

| Case                     | What it holds                                                                                                                                                    |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1 Golden Path           | Migrations, a real worktree commit, a candidate manifest, the verifier runner, artifact finalization, an approval, and a merged PR through the delivery service. |
| T2 Honest Failure        | With the web runner removed, the check is `executed: false` / `driver_unavailable`, and delivery is refused even if older evidence was green.                    |
| T3 Steering Changes Work | A material steer advances `intentRevision`, invalidates old evidence, and ships the revised verified commit.                                                     |
| T4 Restart Exactly Once  | A duplicate approval wakeup resumes once, and a crash after PR creation adopts the existing PR.                                                                  |
| T5 Budget Cap            | A metered turn that hits the USD cap stops the next chargeable step and a competing request. Cleanup still runs.                                                 |
| T6 Checked Revert        | Revert restores the feature paths, keeps an intervening file, and parks a conflict.                                                                              |
| YOLO / YEET              | Auto-answers, safe-path clearance, human override, and sticky provenance in the PR body.                                                                         |

A later case in the same file walks a fresh PM request through the governed dispatch path. From `apps/server` (its `test` script is `vp test run`):

```sh
pnpm test src/factory/execution/ExecutionAcceptanceT1toT6.test.ts -t "fresh PM"
```

From the repo root:

```sh
vp test run apps/server/src/factory/execution/ExecutionAcceptanceT1toT6.test.ts
```

### Public-path acceptance

`apps/server/src/factory/execution/PublicPathAcceptance.test.ts` starts the real server CLI against disposable SQLite and a local Git repository, then drives factory RPC over a WebSocket. Web verification uses Playwright Chromium. GitHub is a fake `gh`. iOS uses a fake `xcrun` and an HTTP WebDriverAgent on loopback. Android uses a fake `adb`. Those mobile cases do not boot a simulator or an emulator.

```sh
vp test run apps/server/src/factory/execution/PublicPathAcceptance.test.ts
```

The cases are `it.live` (they spawn processes). Expect this file to take longer than a unit test.

### Evals

Evals call paid models and are not part of CI. From `evals/`, after `vp i` and the keys that eval needs in the root `.env`:

```sh
pnpm mcp-tool-use --out runs/check
pnpm thread-titles --out runs/titles
pnpm pr-content --out runs/pr
pnpm voice-cleanup --out runs/voice
pnpm test-signal --out runs/signal
pnpm workflow-authoring --out runs/workflow
```

Start with one case. Each eval's README lists models and cost. See [evals/README.md](evals/README.md).

How tests should be written: [docs/internals/15_testing.md](docs/internals/15_testing.md).

## Configuration and deployment

Local development and a deployed coordinator are the same server with different flags and state directories.

- **Default state.** SQLite under the server's state directory. Dev clones use `~/.anduril/dev`. `T3_FACTORY_STATE_DIR` overrides the factory state root.
- **Listen address.** The server default port is `3773` on loopback. The solo BOM treats `127.0.0.1:3773` as the coordinator port and says not to bind that port on a public interface without TLS and session tokens. The dev runner uses `13773` / `5733` instead, so a dev session and a default `anduril` process can run side by side.
- **One writer.** One active coordinator owns requests, leases, and the audit log. A session lock rejects a second writer. There is no replicated failover. Restoring a coordinator means stopping the old process and starting the replacement with the same state, repository paths, secrets, and database.
- **Queue cutover.** Set `ANDURIL_FACTORY_QUEUE_POSTGRES_URL` only after a backup, on an empty dedicated database. Removing the variable later does not safely return the queue to SQLite. [infra/factory](infra/factory/README.md) is the local way to get PostgreSQL, NATS, Redis, and SeaweedFS.
- **Identity.** Pairing is the control plane's session. Factory project membership is separate. Optional SSO is `ANDURIL_FACTORY_OIDC`. The team BOM still says to terminate a proxy-style `FACTORY_OIDC_*` integration outside the server, because that prefix is not parsed.
- **Secrets.** The file vault is `<stateDir>/factory-vault.enc.json`. Prefer `T3_FACTORY_VAULT_MASTER_KEY_HEX`. Audit HMAC and credential fingerprints have their own keys. Vault KV v2 is documented in [apps/server/src/factory/org/credentials/README.md](apps/server/src/factory/org/credentials/README.md).
- **Workers.** Remote checks enroll with a one-time command from **Connections → Workers** and keep state under `~/.anduril-workers`. The worker script is `scripts/factory/distributed/worker.mjs`. Guide: [docs/factory/distributed-checks.md](docs/factory/distributed-checks.md).
- **Bills of materials.** [deploy/factory/BOM-solo.md](deploy/factory/BOM-solo.md), [deploy/factory/BOM-team.md](deploy/factory/BOM-team.md), and the [clean-room install guide](docs/factory/e/deployment/clean-room-install-guide.md). The clean-room guide's `coordinator.json` is a deployment template. The variables the server reads are the ones in [Environment](#environment).
- **Branding for a deployment.** [deploy/factory/BRANDING-AND-LICENSES.md](deploy/factory/BRANDING-AND-LICENSES.md) says to present the deployment as Software Factory, keep upstream MIT notices (`vp run licenses:sync`), and not use T3 logos as the product mark.

## Current status

`main` contains the factory through the mobile verification, execution, delivery, and public-path work (`67a7d0da1c`), on top of the execution-plane landing (`64628f9b9f`) and the Anduril rebrand (`1cb92601d5`). Factory code is in the tree and covered by the suites above. It is a supervised capability.

The December 2026 factory docs still say to keep general unattended use off, and to treat live landing as something an owner turns on after review and rollback gates. Those docs are the qualification record, not a second source of flags. In particular:

- The [claim ledger](docs/factory/baseline/freeze/rc-claim-ledger.md) leaves live external provider certification at 0 of 15 cells, and leaves milestones B2–F and live viewing `PENDING_EXTERNAL`. The [compatibility matrix](docs/factory/e/platforms/compatibility-matrix.md) records loopback results on macOS only. Linux and Windows cells are `untested`.
- The [local web journey](docs/factory/journey-2026-12-11.md) exercised two principals, Chromium in its component tests, and a local Git landing with a substituted builder and a local PR transport. It did not establish a paired full client, a paid provider bill, remote review enforcement, a mobile install, or an independent human sign-off.
- T1–T6 does not open a browser. The public-path file does, for web. Its iOS and Android cases use fixture `xcrun`, fixture `adb`, and a scripted WebDriverAgent. A real simulator, a real emulator, and a production WebDriverAgent have not been the acceptance target.
- The Android guide's real-emulator gate and the Windows worker's external pack remain `PENDING_EXTERNAL`.
- The [greenfield audit](docs/factory/greenfield-audit-2026-12-11.md) says it did not certify every line, native mobile behavior, every adapter, credential isolation, or a live deployment.
- The workflow runtime does not fail over to another host. Remote resume covers a narrow reconciled case. Replaying a step can count node usage twice while the money ledger charges once ([workflow runtime decision](docs/factory/workflow-runtime-decision.md)).
- `agent_device` is not a functioning Android screen reader in the current driver.

Use a disposable repository and a provider account you can afford to meter before pointing the factory at anything you mean to keep.

## Documentation

| Guide                             | Start here                                                             |
| --------------------------------- | ---------------------------------------------------------------------- |
| Factory                           | [docs/factory/README.md](docs/factory/README.md)                       |
| All docs                          | [docs/README.md](docs/README.md)                                       |
| Development                       | [docs/operations/00_development.md](docs/operations/00_development.md) |
| Architecture of the control plane | [docs/internals/01_architecture.md](docs/internals/01_architecture.md) |
| Glossary                          | [docs/internals/00_glossary.md](docs/internals/00_glossary.md)         |
| User guides                       | [docs/user/README.md](docs/user/README.md)                             |

Factory operator entry points: [team setup](docs/factory/team-setup.md), [visual workflows](docs/factory/visual-workflows.md), [distributed architecture](docs/factory/distributed-architecture.md), [roadmap](docs/factory/roadmap-2026-12-11.md).

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md) is the upstream contribution policy and still describes T3 Code. Read it before opening a pull request against that policy. This repository is the Anduril fork. Build from source with the [development runbook](docs/operations/00_development.md).

## Security

[SECURITY.md](SECURITY.md) describes the trust model: an environment is a server running as an OS user, pairing grants a session, and a full-scope session can do what that OS user can do. The factory does not add a sandbox around build scripts or provider turns. Report issues in upstream code as described in that policy. Keep private details out of public issues.

## License and trademarks

Source code in this repository is under the [MIT License](LICENSE). The copyright holder on that license is T3 Tools Inc.

[TRADEMARK.md](TRADEMARK.md) applies to the T3 Code name, T3 Connect, the T3 wordmark, logos, and the official `t3.codes` sites and app-store listings. Those marks are not licensed by the MIT grant. This project uses the name Anduril. It is an unofficial fork and is not affiliated with or endorsed by T3 Tools, Inc. Official T3 Code distributions remain the ones listed in TRADEMARK.md.

Deployments that ship the factory should also follow [deploy/factory/BRANDING-AND-LICENSES.md](deploy/factory/BRANDING-AND-LICENSES.md): present the product as Software Factory, and retain the upstream MIT notices in the bundle.

## Acknowledgements

Anduril is built on T3 Code. Thank you to Theo and the T3 Code team for the open-source control plane this factory runs on: the Effect and SQLite server, the provider harness, the web, desktop, and mobile clients, and the worktree and review flow. The in-app thanks page is at `/thanks` in the web client. Upstream source: [github.com/pingdotgg/t3code](https://github.com/pingdotgg/t3code).

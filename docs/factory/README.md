# Factory docs

Operator and qualification notes for the Anduril software factory. The product overview, local setup, and the flags the server actually reads are in the [repository README](../../README.md).

These pages were written across the factory milestones. When a version pin or an environment-variable name disagrees with the root `package.json` or with `apps/server`, follow the code. The application engine is Node `26.13.1`. Factory services stay off unless `ANDURIL_FACTORY=1`.

## Start here

- [Set up a Factory team](team-setup.md) — first owner, invitations, repository binding, web verification, provider pins.
- [Set up Factory from a terminal](setup-from-terminal.md) — `anduril factory` commands for setting up a new machine from a terminal: repository, verifier presets, workflow.
- [Factory visual workflows](visual-workflows.md) — Board, Designer, the recommended web workflow, and queueing a request.
- [Operating the distributed Factory](distributed-architecture.md) — one coordinator, optional PostgreSQL, NATS, Redis, snapshots, OIDC, and cleanup.
- [Run trusted workflow checks on a separate worker](distributed-checks.md) — enrolled workers and pinned scripts.
- [Workflow runtime decision](workflow-runtime-decision.md) — why runs stay on the SQL interpreter.

Infrastructure for the optional services: [infra/factory/README.md](../../infra/factory/README.md). Deployment bills of materials: [deploy/factory](../../deploy/factory/BOM-solo.md).

## Platforms and verifiers

- [Portable verifier presets](b2/presets/README.md)
- [Android emulator verifier](e/platforms/android-verifier.md)
- [Windows browser worker](e/platforms/windows-worker.md)
- [Linux React-web worker](c1/linux-web-worker.md)
- [Provider and platform compatibility matrix](e/platforms/compatibility-matrix.md)
- [Sentry intake](c2/connectors/sentry.md) and [Bugsnag intake](c2/connectors/bugsnag.md)
- [Live viewing runbook](lv/live-viewing-runbook.md)

## Deployment and operations

- [Clean-room install, upgrade, and restore](e/deployment/clean-room-install-guide.md)
- [Second-organization sign-off log](e/deployment/org2-signoff-log-template.md)
- [B2 starter install guide](b2/install-guide.md) and [external install log](b2/outside-install-log-template.md)
- [Pilot connector runbook](b2/pilot-connector-runbook.md)
- [C1 interruption drill](c1/interruption-drill-runbook.md)
- [Revocation and OS isolation](c1/revocation-and-isolation.md)
- [Milestone D admin pilot](d/admin-pilot-guide.md)
- [Workflow schema](d/workflow-schema.md)
- [Role matrix handoff](d/role-list-handoff-to-e.md)
- [Composed workflows](c2/workflows/README.md)
- [Memory and improvement](f/memory-and-improvement-runbook.md)

## Qualification record

These describe what was exercised and what was still open when they were written. The [repository README](../../README.md#current-status) summarizes the limits that still apply on `main`.

- [Roadmap, 11 December 2026](roadmap-2026-12-11.md)
- [Review, 11 December 2026](review-2026-12-11.md)
- [Web journey, 11 December 2026](journey-2026-12-11.md)
- [Architecture audit](greenfield-audit-2026-12-11.md)
- [Integration hardening](integration-hardening-2026-12-11.md)
- [Improvements pass](improvement-pass-2026-12-11.md)
- [Release-candidate claim ledger](baseline/freeze/rc-claim-ledger.md)
- [Frozen targets](baseline/freeze/README.md) and [signoff packet](baseline/freeze/SIGNOFF.md)

### Baseline A

- [Stock runtime and steering](baseline/runtime/README.md)
- [A-1 Stock build](baseline/runtime/A-1-stock-build.md)
- [A-2 Native steer](baseline/runtime/A-2-steering.md)
- [A-3 Workflow recovery](baseline/runtime/A-3-workflow-recovery.md)
- [A-4 Implementation map](baseline/runtime/A-4-implementation-map.md)
- [A-5 Capability audit](baseline/runtime/A-5-capability-audit.md)
- [Activity replay](baseline/replay/README.md)
- [A-6 Fixtures](baseline/replay/A-6-fixtures.md)
- [A-7 Fixture player](baseline/replay/A-7-fixture-player.md)
- [A-8 In-phase silence](baseline/replay/A-8-live-silence.md)
- [A-9 Wait distributions](baseline/replay/A-9-wait-distributions.md)
- [Replay evidence follow-up](baseline/replay/A-gate-evidence.md)
- [Sanitization review](baseline/replay/sanitization-review.md)
- [Verifier transfer findings](baseline/transfer/README.md)

### Milestone B1

- [Scored-run checklist](b1/scored-run-checklist.md)
- [Pilot preset](b1/pilot/README.md) and [pilot request](b1/pilot/request.md)
- [Steering qualification](b1/qualifications/steering.md)
- [Composer qualification](b1/qualifications/composer.md)
- [Live progress qualification](b1/qualifications/live-progress.md)
- [Runtime evidence](b1/qualifications/runtime-s11.md)
- [Register amendment draft](b1/register-amendment-draft.md)
- [Merged staging draft](b1/register-amendment-merged-draft.md)
- [Steering section amendment](b1/register-amendment-steering.md)

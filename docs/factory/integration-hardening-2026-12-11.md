# Factory integration hardening · December 11, 2026

This supplements the [greenfield audit](greenfield-audit-2026-12-11.md) and [local journey](journey-2026-12-11.md). It covers the combined working tree on `factory/rc-execution-plane` based on `1cb92601d5`. The base commit alone does not contain these changes.

## What changed for operators

| Situation                                                        | Enforced behavior                                                                                                                                                              | Regression coverage                                                                                                                                                                 |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A request supplies its own checkout, branch or base commit       | Use the server’s saved project binding. Check the leased Git workspace again before dispatch, trusted actions and finalization. Refuse moved, detached or redirected sessions. | [Workspace authority](../../apps/server/src/factory/intake/IntakeWorkspaceAuthority.test.ts), [dispatch](../../apps/server/src/factory/execution/ProviderMeteredDispatcher.test.ts) |
| A provider reports that it accepted a correction                 | Match the persisted server message, run, provider instance, turn and attempt before crediting delivery. Support replay of an already persisted receipt.                        | [Ingestor](../../apps/server/src/orchestration-v2/ProviderEventIngestor.test.ts), [delivery](../../apps/server/src/factory/steering/SteeringUpstreamDelivery.test.ts)               |
| A decision or release races a change in access                   | Require a nonblank explanation for a new decision. Recheck delivery and revert authority after remote resolution and immediately before the write.                             | [Decisions](../../apps/server/src/factory/steering/SteeringDecisions.test.ts), [delivery](../../apps/server/src/factory/execution/GitHubPrDeliveryService.test.ts)                  |
| A check needs an exception                                       | Request approval first. Grant against the matching approved command for the same run and criterion. Older approvals without those identifiers need fresh review.               | [Evidence RPC](../../apps/server/src/factory/evidence/EvidenceRpc.test.ts)                                                                                                          |
| Another admin changes the active workflow during rollback review | Require the version the admin reviewed. Compare it inside the transaction and in the pointer update. A conflict leaves the pointer and audit log unchanged.                    | [Publish controller](../../apps/server/src/factory/authoring/registry/PublishController.test.ts)                                                                                    |
| Permissions refresh during authoring                             | Hide unsaved input during resync, restore it after successful authorization, and remove it on confirmed revocation.                                                            | [Workspace in Chromium](../../apps/web/src/factory/workspace/FactoryWorkspace.browser.test.tsx)                                                                                     |

## Compatibility and verification boundaries

Deploy the updated contracts, web client and server together. Rollback callers must send `expectedActiveVersion`. Waiver requests include the run ID. Client preflight checks use the same 68 Factory mutation scopes as the server. Project and run authorization still happen in handlers. The web catalogs include English seeds for new strings pending translation.

The [acceptance suite](../../apps/server/src/factory/execution/ExecutionAcceptanceT1toT6.test.ts) runs the default and owner-selected workflows with disposable repositories, SQLite, real Git and Chromium. It checks the corrected preview, delivery, refusal of a stale revert and restoration with an intervening file preserved. A third scenario republishes a queued workflow and requires zero provider turns. Provider and GitHub operations use test doubles. Local results establish neither live credential isolation nor remote delivery or device qualification.

## Final local results

| Scope                                                          | Passed | Skipped |
| -------------------------------------------------------------- | -----: | ------: |
| Server Factory, RPC authorization and provider event ingestion |  1,459 |       1 |
| Web Factory and workflows, including Chromium                  |    367 |       0 |
| Contracts, shared, client runtime and intake SDK               |     80 |       0 |

The skipped test invokes a live Claude classifier and requires an explicit model selection. All six package typechecks passed. Lint and formatting passed on 444 changed TypeScript files. Web catalog extraction and the catalog freshness check passed. Existing non-English translations for retained keys were unchanged.

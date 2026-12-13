# Pilot Connector Runbook (`B2-13`)

This runbook defines the vendor-agnostic procedure for connecting an external target repository to the Milestone B2 intake, isolated verification, and verified preview pipeline without storing raw secrets or repository-specific code hacks in the factory.

## 1. Prerequisites & Security Boundaries

1. **Sanitized configuration only:**
   - All connector configs MUST validate against `PilotConnectorConfig` (`packages/contracts/src/factoryConnector.ts`).
   - Store **secret reference names only** (uppercase `ENV_VAR` identifiers such as `PILOT_PREVIEW_DEPLOY_TOKEN`) in `secretNames`. Never commit raw tokens, API keys, or URLs with embedded credentials (`https://user:pass@...`).
   - Never hardcode machine-specific host paths in presets or connector configs.
2. **Verifier isolation (§ 3.7):**
   - `VerifierLauncher` strips all publication, signing, and deployment environment variables (including `EXPO_TOKEN`, `EAS_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`, `NPM_TOKEN`, `VERCEL_TOKEN`, `ASANA_TOKEN`, and Apple signing passwords) before launching any verifier plugin.
   - Only `OutboundDispatcher` (via registered preview senders) holds publication authority.
3. **`.claude/settings*.json` prerequisite check (Mandatory before any live pilot run):**
   - Before executing against a live external repository, inspect the target repository root and user workspace for `.claude/settings.json` and `.claude/settings.local.json`:
     ```bash
     ls -la "$PILOT_REPO_PATH/.claude/" 2>/dev/null || echo "No repo-level .claude directory"
     ```
   - Confirm that the repo-level `.claude/settings*.json` policy complies with the active isolation ruling (no unexpected hooks, unscoped shell auto-approvals, or credential-bearing MCP servers inherited by verifier/builder sessions).
   - Record the check outcome (absent, isolated, or explicitly approved) in the gate evidence log before proceeding.

## 2. Environment Variables

Set these variables in the operator's local shell (never checked into git or SQLite):

| Variable                     | Required For                                            | Purpose                                                                                                                         |
| ---------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `T3CODE_FACTORY`             | All runs                                                | Enables factory coordinator, steering, and B2 evidence/preview runtime (`1` / `true`).                                          |
| `PILOT_REPO_PATH`            | Workspace preparation                                   | Absolute local path to the target repository checkout on the operator's machine.                                                |
| `PILOT_CONNECTOR_CONFIG`     | Connector runner                                        | Path to the local JSON file conforming to `PilotConnectorConfig`.                                                               |
| `PILOT_VERIFIER_PRESET`      | Verification stage                                      | Path to the JSON preset conforming to `VerifierPresetConfig` (web or iOS).                                                      |
| `EXPO_TOKEN`                 | Optional (`ios_device_build` / `eas_compatible_update`) | Scoped Expo token used exclusively by `OutboundDispatcher` preview senders — stripped from verifier processes.                  |
| `PILOT_PREVIEW_DEPLOY_TOKEN` | Optional (`web_preview`)                                | Scoped preview deployment token used exclusively by `OutboundDispatcher` web preview sender — stripped from verifier processes. |

## 3. Running the Sanitized Fixture Connector (Autonomous Dry Run)

Before pointing at a live external repository, verify the local pipeline end-to-end using the sanitized fixture connector:

```bash
pnpm --filter t3 exec vp test run src/factory/connector/
```

Confirm:

- `PilotConnector.test.ts` passes config sanitization and refuses preview publication when acceptance is `false`.
- `SanitizedPilotConnector.test.ts` passes end-to-end: frozen criteria -> `VerifierLauncher` (`verifier@1` recorded in `factory_steering_template_uses`) -> content-addressed proof in `ArtifactStorePort` -> derived acceptance in `VerdictPort` -> preview card published via `PreviewStorePort`.

## 4. Live Pilot Execution & Evidence Collection

1. **Validate connector config & `.claude/settings` prerequisite:**
   - Run `validatePilotConnectorConfig` against `$PILOT_CONNECTOR_CONFIG` (must pass with zero raw secrets or embedded URL credentials).
   - Log the `.claude/settings*.json` check result.
2. **Ingest & freeze criteria:**
   - Extract acceptance criteria exclusively from the PM request (never builder notes) and freeze them in `factory_evidence_criteria` at `(requestId, intentRevision)`.
3. **Run isolated verification:**
   - Launch configured verifier plugin(s) through `VerifierLauncher`.
   - Confirm every verification artifact carries all 8 required § 3.7 bindings (`buildId`, `headRevision`, `attemptId`, `criterionId`, `toolCallId`, `contentSha256`, `intentRevision`, `viewers`) and is stored under `<stateDir>/factory/evidence/<sha256>`.
   - Read access is checked live: a reader must currently hold a project role that may read evidence, so a member removed later loses access. The connector's `viewers` are also bound as an explicit restriction, so only listed people who still hold a role can read this evidence. Verification run by Factory itself lists the project's members instead; that list is not a restriction, so an owner added later can read the proof.
   - Confirm ambient snapshots (if enabled) remain strictly separate under `<stateDir>/factory/snapshots/` and are tagged `store: "ambient"`.
4. **Verify derived acceptance & publish preview:**
   - Call `factory.evidence.getRunReport` and verify `acceptance.accepted === true`, `accounting.blocked === 0`, `accounting.failed === 0`.
   - Publish preview through `OutboundDispatcher` (`factory.preview.publish`). Record the resulting `PreviewCard` ID, `testedHead`, `buildId`, `binaryProvenance` (confirming simulator vs installable device binary identities are shown separately), and `effectKey`.
5. **Gate Evidence Bundle:**
   - Capture the following for the Milestone B2 gate table:
     - Connector config (sanitized, secret names only)
     - `.claude/settings*.json` prerequisite check note
     - `factory.evidence.getRunReport` JSON summary (`SuiteAccounting` + `RunAcceptance`)
     - Verification artifact IDs + SHA-256 digests + `verifier@1` template use row
     - Published `PreviewCard` record (`testedHead`, `buildId`, `artifactKind`, `artifactIdentity`, `binaryProvenance`)
     - Any recorded reason-bearing `DecisionRecordView` entries (`factory.decisions.listForRequest`)

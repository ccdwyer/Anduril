# Release-Candidate Qualification Claim Ledger (`factory/rc-execution-plane`)

**Current candidate baseline:** `factory/rc-execution-plane` (execution-plane + Fable 5.2 audit remediation pass on top of `64628f9b9f`)
**Phase 0 reconciliation merge commit:** `bed2a3c08adf045dec2258815f6eea3804b70c34`
**Parents:**

1. First parent (`factory/integration`): `81f58bcde1` (B1 implementation + signed automated exit receipt)
2. Second parent (`factory/fable-review-fixes`): `db5fe9a726` (Milestones B2, C1, C2, D, E, F, optional Live Viewing, and Fable 5.2 Round-1/2/3 security & runtime remediations)
   **Common merge base:** `79fd5ed430aeca72bc5ce211581074f00fccdb71`
   **Overlapping changed paths from merge base:** `0` (`README.md` and `SIGNOFF.md` preserved byte-for-byte from `81f58bcde1`; signed blobs at `53dfbf289b` intact).

---

## 1. Historical B1 Provenance (Preserved, Never Re-Claimed Without Evidence)

| Claim / Artifact                                | Original Tested Commit      | Provenance Disposition                                                   |
| ----------------------------------------------- | --------------------------- | ------------------------------------------------------------------------ |
| Live Progress R1–R5                             | `18a8674008`                | Preserved historical record                                              |
| Codex Scope A Steering + Drills                 | `10cdd83e10`                | Preserved historical record                                              |
| Claude Scope A Steering + Drills                | `79fd5ed430`                | Preserved historical record                                              |
| Q2 Classifier Calibration (`claude-haiku-5-5`)  | `79fd5ed430`                | Preserved unless classifier, template, runtime, or scoring inputs change |
| Signed freeze blobs (`README.md`, `SIGNOFF.md`) | `53dfbf289b` / `81f58bcde1` | Preserved byte-for-byte on `factory/rc-execution-plane`                  |

## 2. Claims Requiring Fresh Evidence on the Reconciled Candidate

Because `79fd5ed430..db5fe9a726` modifies `FactoryCoordinator.ts`, `FactoryIngestor.ts`, `SteeringIdentity.ts`, `SteeringDecisions.ts`, `SteeringClassification.ts`, `OutboundDispatcher.ts`, `runtimeLayer.ts`, `ws.ts`, `http.ts`, and `ChatView.tsx`, the following behaviors must be re-earned on the final execution-plane candidate:

- Database migration cleanly upgrading both an empty database and a B1-era database.
- R1–R5 activity/wait/display latency under the composed B1–F + LV + execution-plane runtime.
- Steering behavior (T3: mid-run correction changes builder behavior/diff + application verdict + evidence invalidation) on supported providers (`Claude`, `ChatGPT/Codex`, `Grok`, `Gemini`).
- Approval resume, budget caps, candidate-bound verification, PR merge delivery, and checked application-code revert (T1–T6).

## 3. Open External / Human Gates (Carried Forward Unchanged)

- **B1 R17:** PM live walkthrough and grading remain open on `software-factory` (`81f58bcde1`) or the promoted candidate.
- **B1 recorded exceptions:** Claude competing Sends hold rate (2/4 across passes), 1 ignored delivered correction, 1/1 indeterminate continuation classification per harness, in-memory hold restart limit.
- **Provider compatibility matrix:** 0/15 externally certified cells until live paid-provider qualification runs complete.
- **T7 historical replay parity:** Cohort selection and blind adjudication deferred to Fable 5.2.
- **Milestones B2–F & Optional LV:** Remain `PENDING_EXTERNAL` until live external/device/pilot sign-offs close.

# Milestone B2-14 · External Clean-Mac Install Log Template

> **Purpose:** Record an independent clean-Mac installation and verification run performed by an external operator following [`docs/factory/b2/install-guide.md`](./install-guide.md) with zero team intervention. Capture wall-clock timing, every stumble/workaround, decisive verdict tables for both outside reference repositories, and any single-machine assumptions to hand off to Milestone C1.

---

## 1. Operator & Clean-Mac Metadata

| Field                                     | Value                                                                                                          |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| **Operator Name / Handle**                |                                                                                                                |
| **Date (UTC)**                            |                                                                                                                |
| **Clean-Mac Attestation**                 | [ ] Confirmed machine had no prior Software Factory checkout, custom tool directories, or internal team config |
| **macOS Version & Hardware**              | e.g., macOS 15.x · Apple M3 / 24 GB RAM                                                                        |
| **Repository Commit SHA**                 |                                                                                                                |
| **Node.js Version (`node -v`)**           |                                                                                                                |
| **pnpm Version (`pnpm --version`)**       |                                                                                                                |
| **Xcode Version (`xcodebuild -version`)** |                                                                                                                |
| **iOS Simulator Runtime**                 |                                                                                                                |
| **Harness Used**                          | [ ] Claude Code [ ] Codex CLI (version: `...`)                                                                 |
| **EAS Device Preview Tested?**            | [ ] Yes (optional) [ ] No (local simulator suite only)                                                         |

---

## 2. Wall-Clock Timing Breakdown

| Phase                                                  | Start (UTC) | End (UTC) | Elapsed (min) | Notes |
| ------------------------------------------------------ | ----------: | --------: | ------------: | ----- |
| 1. Fresh clone & initial `--preflight-only`            |             |           |               |       |
| 2. Prerequisite remediation (if any)                   |             |           |               |       |
| 3. Starter installer (`install.sh`) & `pnpm typecheck` |             |           |               |       |
| 4. React Web reference repo setup & verification       |             |           |               |       |
| 5. Expo iOS reference repo setup & verification        |             |           |               |       |
| 6. Optional EAS device preview check                   |             |           |               |       |
| **Total Wall-Clock Time**                              |             |           |  **\_\_ min** |       |

---

## 3. Preflight Output Capture

Paste the final passing output of `./scripts/factory/b2/installer/install.sh --preflight-only --json` (redact any personal usernames or tokens if present):

```json
{
  "ok": true,
  "stateDir": "...",
  "checks": []
}
```

---

## 4. Stumbles, Ambiguities & Workarounds Log

Log **every** error, unclear instruction, missing prerequisite message, or workaround encountered during the run. Leave zero stumbles unrecorded.

| #   | Phase | What Happened (Exact Command / Error) | Workaround / Resolution Taken | Doc or Installer Fix Needed? |
| --- | ----- | ------------------------------------- | ----------------------------- | ---------------------------- |
| 1   |       |                                       |                               |                              |
| 2   |       |                                       |                               |                              |
| 3   |       |                                       |                               |                              |

---

## 5. Reference Repo #1 Verdict Table — React Web (`create-vite` `react-ts`)

- **Preset Used:** `docs/factory/b2/presets/react-web-vite.preset.json`
- **Target Repo Source Code Modified?** `[ ] No (0 lines changed)` `[ ] Yes (explain in § 4)`
- **Tested Head SHA:** `____________________`
- **Build ID:** `____________________`

### Suite Accounting

| Total | Executed | Passed | Failed | Blocked | Excepted | Run Accepted?  |
| ----: | -------: | -----: | -----: | ------: | -------: | :------------: |
|       |          |        |        |         |          | [ ] Yes [ ] No |

### Per-Criterion Verdicts

| Criterion ID | Title | Verdict (`pass`/`fail`/`blocked`/`exception`) | Executed? | Expected vs Observed Summary | Verification Artifact IDs |
| ------------ | ----- | --------------------------------------------- | :-------: | ---------------------------- | ------------------------- |
|              |       |                                               |           |                              |                           |
|              |       |                                               |           |                              |                           |

---

## 6. Reference Repo #2 Verdict Table — Expo iOS Simulator (`create-expo-app` `blank-typescript`)

- **Preset Used:** `docs/factory/b2/presets/expo-ios-blank.preset.json`
- **Target Repo Source Code Modified?** `[ ] No (0 lines changed)` `[ ] Yes (explain in § 4)`
- **Tested Head SHA:** `____________________`
- **Simulator Binary Identity (`ios_simulator_build`):** `____________________`
- **EAS Credits Consumed:** `0`

### Suite Accounting

| Total | Executed | Passed | Failed | Blocked | Excepted | Run Accepted?  |
| ----: | -------: | -----: | -----: | ------: | -------: | :------------: |
|       |          |        |        |         |          | [ ] Yes [ ] No |

### Per-Criterion Verdicts

| Criterion ID | Title | Verdict (`pass`/`fail`/`blocked`/`exception`) | Executed? | Expected vs Observed Summary | Verification Artifact IDs |
| ------------ | ----- | --------------------------------------------- | :-------: | ---------------------------- | ------------------------- |
|              |       |                                               |           |                              |                           |
|              |       |                                               |           |                              |                           |

---

## 7. Single-Machine Assumptions Handoff List (for Milestone C1)

Document every single-machine assumption observed during install, build, simulator execution, snapshot capture, or preview serving so Milestone C1 can eliminate them cleanly.

| #   | Area (Installer / Verifier / Preview / Storage / Auth) | Single-Machine Assumption Observed | Impact When Moving to Multi-Machine / Remote Workers (C1) | Suggested C1 Mitigation |
| --- | ------------------------------------------------------ | ---------------------------------- | --------------------------------------------------------- | ----------------------- |
| 1   |                                                        |                                    |                                                           |                         |
| 2   |                                                        |                                    |                                                           |                         |
| 3   |                                                        |                                    |                                                           |                         |

---

## 8. Operator Sign-Off

- **Clean install succeeded without team help:** `[ ] Yes` `[ ] No`
- **Both outside reference repos produced decisive verification verdicts with config only:** `[ ] Yes` `[ ] No`
- **Operator Signature / Handle & Date:** `____________________________________`

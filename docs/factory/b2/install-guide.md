# Milestone B2 Clean-Mac Starter Install & Verification Guide

This guide walks an operator through installing the Software Factory B2 preview and verification pipeline on a clean macOS machine, verifying both outside reference repositories (React Web and Expo iOS Simulator) using configuration presets alone, and optionally enabling EAS internal-device previews.

Every step in this guide is self-contained and relies strictly on standard public macOS developer tools and your own `$HOME` directory.

---

## 1. Prerequisites

### Candidate builds and tests

The verifier checks that it can start a sandbox. If that check fails, project setup explains the problem and verification is blocked, including for existing projects. On macOS the verifier uses `/usr/bin/sandbox-exec`.

On a Linux verification worker, install bubblewrap at `/usr/bin/bwrap` (on Ubuntu, `sudo apt-get update && sudo apt-get install bubblewrap`). As the service account, run `bwrap --unshare-all --ro-bind /usr /usr --ro-bind /lib /lib --ro-bind-try /lib64 /lib64 /usr/bin/true`. If user namespaces are denied, check `sysctl kernel.apparmor_restrict_unprivileged_userns`. With the [Ubuntu 24.04 restriction](https://documentation.ubuntu.com/release-notes/24.04/) enabled (`1`), have the administrator enable the distribution's AppArmor profile granting `userns` for `/usr/bin/bwrap`. Keep the system-wide restriction enabled. Retry project setup after 30 seconds.

Put the required executables, including Node, on the server's PATH. For mise, asdf and Volta shims, install the version the project specifies in `mise.toml`, `.mise.toml`, `.tool-versions` or the `volta` field of `package.json`. Node can also use `.node-version` or `.nvmrc`. Use an exact version or numeric prefix. The verifier treats `latest` and `system` as unpinned. For Node, `lts` and `lts/*` select the highest installed even-numbered major. Use a numeric version for a named LTS release. If a pinned version is missing, verification blocks until it is installed.

The verifier grants a tool in a personal folder such as `~/.local/bin` access to its own executable. It also allows the tool’s own npm, pnpm, Yarn, Corepack or Vite package directory and recognizes library directories inside versioned tool installations. For tools that need extra libraries, set `ANDURIL_VERIFIER_READ_ONLY_PATHS` to colon-separated absolute directories on the server and restart it. For example, use `/opt/example/sdk:/opt/example/lib`. All candidates can read these directories. Choose only dedicated tool folders without credentials. The verifier refuses the home directory, its ancestors and Anduril data directories.

### Required for Local Web + iOS Simulator Verification

| Tool                         | Minimum Version           | Install / Setup Command                                                                                                                 |
| ---------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| macOS                        | 14+ (Sonoma or newer)     | System Settings → Software Update                                                                                                       |
| Node.js                      | 25+                       | `brew install node` (or `fnm install 25`)                                                                                               |
| `pnpm`                       | 10+                       | `corepack enable && corepack prepare pnpm@latest --activate`                                                                            |
| `git`                        | 2.40+                     | `xcode-select --install` or `brew install git`                                                                                          |
| `python3`                    | 3.10+                     | `brew install python@3.12`                                                                                                              |
| Xcode & Command Line Tools   | Xcode 16+                 | Install Xcode from App Store, then `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer && sudo xcodebuild -license accept` |
| iOS Simulator Runtime        | Any available iOS runtime | `xcodebuild -downloadPlatform iOS`                                                                                                      |
| CocoaPods (`pod`)            | 1.15+                     | `brew install cocoapods`                                                                                                                |
| Chromium or Google Chrome    | Current stable            | `brew install --cask chromium` (or set `CHROME_PATH`)                                                                                   |
| Agent Harness (at least one) | Claude Code or Codex CLI  | `claude auth login` (or `ANTHROPIC_API_KEY`) and/or `codex login` (or `OPENAI_API_KEY`)                                                 |

### Optional (Required Only for Physical iOS Device Previews via EAS)

| Tool / Credential                | Purpose                                                       | Setup Command                                     |
| -------------------------------- | ------------------------------------------------------------- | ------------------------------------------------- |
| Apple Developer Signing Identity | Signs internal ad-hoc iOS builds                              | Xcode → Settings → Accounts → Manage Certificates |
| `eas-cli`                        | Submits internal-distribution builds & compatible OTA updates | `pnpm add -g eas-cli`                             |
| `EXPO_TOKEN` or `eas login`      | Authenticates EAS build submission and readback lookup        | `eas login` or export `EXPO_TOKEN`                |

---

## 2. Clone the Repository & Run Preflight

1. Clone the repository into a clean workspace directory under your home folder:

   ```bash
   mkdir -p "$HOME/Developer"
   cd "$HOME/Developer"
   git clone <repository-url> software-factory
   cd software-factory
   ```

2. Run the B2 preflight checker before installing dependencies:

   ```bash
   ./scripts/factory/b2/installer/install.sh --preflight-only
   ```

   For machine-readable output (useful for recording your install log):

   ```bash
   ./scripts/factory/b2/installer/install.sh --preflight-only --json
   ```

3. Resolve any `[FAIL]` items using the exact `Fix:` command printed beside each check, then re-run `--preflight-only` until it exits `0` with `Preflight PASSED`.

   > **Note:** Warnings (`[WARN]`) on `apple_signing_identity`, `eas_cli`, or `expo_auth` do not block local Web and iOS Simulator verification. Add `--require-device-preview` only when preparing physical iOS device previews.

---

## 3. Run the Starter Installer

Run the starter installer to verify prerequisites, create your writable state directory (default: `$HOME/.local/state/software-factory`), and install locked workspace dependencies:

```bash
./scripts/factory/b2/installer/install.sh
```

To use a custom state directory:

```bash
export FACTORY_STATE_DIR="$HOME/.local/state/software-factory"
./scripts/factory/b2/installer/install.sh --state-dir "$FACTORY_STATE_DIR"
```

Verify the workspace compiles cleanly:

```bash
pnpm typecheck
```

---

## 4. Verify Outside Reference Repo #1: React Web (Vite `react-ts`)

This verification runs strictly through configuration (`docs/factory/b2/presets/react-web-vite.preset.json`) with **zero edits to the target repository's source code**.

1. Scaffold a fresh public Vite React TypeScript app outside the factory repository:

   ```bash
   mkdir -p "$HOME/Developer/factory-reference-repos"
   cd "$HOME/Developer/factory-reference-repos"
   npm create vite@latest web-ref-app -- --template react-ts
   cd web-ref-app
   npm ci
   npm run build
   git init && git add -A && git commit -m "chore: initial vite react-ts baseline"
   ```

2. Bind the React Web preset (`docs/factory/b2/presets/react-web-vite.preset.json`) to this project in Software Factory (configuring `login.mode: "none"` and `accountProvider: "none"`).

3. Run the Web verifier against the built `dist/` bundle and exact `HEAD` commit:
   - Confirm every frozen criterion records `expected` vs `observed`, a decisive verdict (`pass` or `fail`, never silently accepted on `blocked`), and at least one bound verification artifact (`headRevision`, `buildId`, `intentRevision`, `contentSha256`).
   - Confirm ambient target-window snapshots are labeled **"Ambient snapshot — not proof"** and can be toggled off per project while leaving text progress 100% readable.

---

## 5. Verify Outside Reference Repo #2: Expo iOS Simulator (`blank-typescript`)

This verification runs locally on an iOS Simulator `.app` build using `docs/factory/b2/presets/expo-ios-blank.preset.json` with **zero EAS build credits** and **zero edits to the target repository's source code**.

1. Confirm an available iOS Simulator device:

   ```bash
   xcrun simctl list devices available
   ```

2. Scaffold a fresh public Expo TypeScript app outside the factory repository:

   ```bash
   cd "$HOME/Developer/factory-reference-repos"
   npx create-expo-app@latest ios-ref-app --template blank-typescript
   cd ios-ref-app
   npm ci
   npx expo prebuild --platform ios --non-interactive
   (cd ios && pod install)
   git init && git add -A && git commit -m "chore: initial expo blank-typescript baseline"
   ```

3. Build a local iOS Simulator `.app` binary (`xcodebuild -workspace ios/*.xcworkspace -scheme <Scheme> -configuration Release -sdk iphonesimulator -derivedDataPath "$HOME/.cache/factory-ios-derived"`) and bind `docs/factory/b2/presets/expo-ios-blank.preset.json` with your target `bundleId`, `appLinkSchemes`, and simulator UDID (or disposable simulator mode).

4. Run the iOS verifier against the exact simulator `.app` binary and `HEAD` commit:
   - Confirm simulator state resets cleanly between attempts.
   - Confirm every criterion emits a decisive verdict bound to exact `headRevision` and simulator binary identity (`ios_simulator_build`).
   - Confirm the UI keeps simulator binary identity separate from any installable device binary identity.

---

## 6. Optional: EAS Internal-Device Preview Setup

Enable this section only when you need installable previews on a physical iOS device:

1. Install EAS CLI and authenticate:

   ```bash
   pnpm add -g eas-cli
   eas login
   # Or set EXPO_TOKEN in your shell environment / secret manager
   ```

2. Ensure your Apple Developer signing identity and ad-hoc provisioning profile are installed in Xcode, then verify strict preflight:

   ```bash
   ./scripts/factory/b2/installer/install.sh --preflight-only --require-device-preview
   ```

3. Preview publication rules enforced automatically by the factory:
   - All web and EAS publications flow exclusively through `OutboundDispatcher` (blocked if an active steering hold or stale intent exists).
   - **Native change (`needs_fresh_binary`):** If `ios/`, `app.json`/`app.config.*` native plugins, native dependencies in `package.json`, or `Podfile.lock` changed since the base device binary, `preview.eas_update` is refused before claim and prompts for a fresh `build.eas_submit`.
   - **Expired preview link (`link_expired`):** Past `expiresAtMs`, preview links disable install/open actions and prompt for a fresh preview.
   - **Ambiguous submission (`submission_ambiguous`):** If an EAS submission times out or crashes after claim, the factory never retries blindly; use the **Reconcile** action to settle via the recorded deterministic `readbackKey` (`factory-effect-<hash>`).

---

## 7. Troubleshooting

| Symptom                                      | Cause                                             | Fix                                                                                                           |
| -------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `macos` or `node` fails preflight            | Older macOS or Node.js < 25                       | Upgrade macOS / install Node.js 25+ and verify `node -v`.                                                     |
| `xcode` fails with `xcode-select` error      | Only Command Line Tools installed (no full Xcode) | Install Xcode, run `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer` and accept the license.  |
| `ios_simulator_runtime` fails                | No iOS runtime downloaded in Xcode                | Run `xcodebuild -downloadPlatform iOS` and re-check `xcrun simctl list runtimes`.                             |
| `chromium` fails                             | Chrome/Chromium not in `/Applications` or `PATH`  | Run `brew install --cask chromium` or export `CHROME_PATH`.                                                   |
| `harness_claude` & `harness_codex` both fail | Neither CLI is authenticated                      | Authenticate at least one harness (`claude auth login` or `codex login`).                                     |
| `state_dir` fails                            | Target state directory is not writable            | Set `FACTORY_STATE_DIR="$HOME/.local/state/software-factory"` and ensure directory permissions allow writing. |

For an external pilot install (Milestone B2-14), record your run in a copy of [`docs/factory/b2/outside-install-log-template.md`](./outside-install-log-template.md).

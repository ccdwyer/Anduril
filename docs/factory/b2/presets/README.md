# Milestone B2 Portable Verifier Presets (`B2-8`)

Milestone B2 verifiers are strictly **config-only**: onboarding a new web or Expo iOS repository requires only a JSON preset validated against `VerifierPresetConfig` (`schemaVersion: 1`), with **zero per-repo code edits**, **zero hardcoded host paths**, and **zero private backend dependencies**.

## Included Reference Presets

| Preset File                                                  | Target Template                                              | Platform | Auth / Account Provider                    | Cost                      |
| ------------------------------------------------------------ | ------------------------------------------------------------ | -------- | ------------------------------------------ | ------------------------- |
| [`react-web-vite.preset.json`](./react-web-vite.preset.json) | Unmodified `npm create vite@latest -- --template react-ts`   | `web`    | `accountProvider: "none"`, `login: "none"` | $0 local                  |
| [`expo-ios-blank.preset.json`](./expo-ios-blank.preset.json) | Unmodified `npx create-expo-app --template blank-typescript` | `ios`    | `accountProvider: "none"`, `login: "none"` | $0 local simulator `.app` |

## Schema Reference (`schemaVersion: 1`)

### Common Fields

- `schemaVersion` (`1`, required): Preset schema version.
- `presetId` (string, required): Unique identifier for this preset.
- `platform` (`"web" | "ios"`, required): Discriminator selecting the verifier plugin (`factory.verifier.web` or `factory.verifier.ios`).
- `description` (string, optional): Human-readable summary.
- `buildCommand` (string, required): Command that produces the verifiable build artifact inside the target repo.
- `accountProvider` (object, required):
  - `{ "mode": "none" }`: Default for public apps with no test-account backend.
  - `{ "mode": "script", "command": "...", "args": [...], "envSecretNames": [...], "timeoutMs": 15000 }`: Project-supplied setup script printing JSON `{ headers?, cookies?, launchEnv?, credentials? }`.
  - `{ "mode": "http_fixture", "endpointUrl": "http://...", "method": "POST", "authSecretName": "...", "timeoutMs": 15000 }`: Project-supplied HTTP fixture endpoint.
- `login` (object, required):
  - `{ "mode": "none" }`: Default for public apps; skips login cleanly.
  - `{ "mode": "credentials", "usernameSecretName": "...", "passwordSecretName": "...", "loginPath"?: "...", "usernameSelector"?: "...", "passwordSelector"?: "...", "submitSelector"?: "..." }`: Optional form login using secret names bound per project.
  - `{ "mode": "custom", "scriptCommand": "...", "args"?: [...], "envSecretNames"?: [...] }`: Project-supplied custom login step.
- `timeoutMs` (positive integer, optional): Timeout for browser or simulator verification steps.

### Web-Specific Fields (`platform: "web"`)

- `previewCommand` (string, required): Command that serves the built web assets locally (for example `npx vite preview --host 127.0.0.1 --port 4173 --strictPort`).
- `targetUrl` (string, required): `http://` or `https://` URL inspected by the web verifier.
- `browserDriver` (`"chromium" | "playwright" | "argent"`, optional): Browser driver adapter (defaults to `"chromium"`).
- `headless` (boolean, optional): Run headless Chromium (defaults to `true`).
- `viewport` (`{ width, height }`, optional): Viewport dimensions (defaults to `1280x800`).
- `readyCheckPath` (string, optional): Path probed before inspection begins (defaults to `"/"`).

### iOS-Specific Fields (`platform: "ios"`)

- `bundleId` (string, required): Bundle identifier of the local simulator `.app` build.
- `appLinkSchemes` (string[], required): Deep-link URL schemes allowed for launch validation and `verifier@1` prompts.
- `launchUrl` (string, optional): Optional deep-link opened after launch; its scheme MUST appear in `appLinkSchemes`.
- `appPath` (string, optional): Relative path to the built `.app` bundle inside the repo (or discovered from `derivedDataDir`).
- `simulatorDriver` (`"simctl" | "argent"`, optional): Simulator driver adapter (defaults to `"simctl"`).
- `simulatorDeviceName` (string, optional): Preferred simulator device model (for example `"iPhone 16"`).
- `simulatorUdid` (string, optional; required for a production binding): The simulator the verifier uses. Give it a simulator kept for verification only, never one open in T3 Code's Device panel or used by a person: the verifier reinstalls or erases it and drives it. See [Devices for mobile verification](../../../../README.md#devices-for-mobile-verification).
- `resetMode` (`"uninstall_reinstall" | "erase_boot"`, optional): State reset strategy between verification attempts.
- `derivedDataDir` (string, optional): Relative Xcode derived data directory (for example `"ios/build"`).
- `toolPaths` (record of string to string, optional): Explicit tool binary overrides (for example `{ "xcrun": "xcrun" }`). Never hardcode personal user home paths.

### Android-Specific Fields (`platform: "android"`)

- `packageName` (string, required): Application id of the APK the build makes.
- `apkPath` (string, optional): Relative path of the built APK (defaults to `android/app/build/outputs/apk/release/app-release.apk`).
- `emulatorSerial` (string, required unless `deviceId` is set): The emulator the verifier uses, for example `emulator-5580`. There is no default device.
- `emulatorAvdName` (string, optional): The AVD that serial must be. The verifier checks it before it uninstalls or clears anything, and touches nothing if they differ.
- `emulatorDriver` (`"adb"`, optional): `adb` is the driver that can read the screen.

### Mobile Screen Fields (`platform: "ios"` and `"android"`, all optional)

How the verifier knows the app has started and which screen is in front. See [What a mobile verdict may say](../../e/platforms/mobile-verdicts.md).

- `readyMarker` (`{ "texts"?: string[], "ids"?: string[] }`): The launch has finished once any of these texts, or an element with any of these accessibility ids (a React Native `testID`), is on screen. Without it, the launch has finished once the screen holds still and shows more than a splash.
- `screens` (record of screen name to marker): Markers for the screens criteria name. `"screens": { "home": { "texts": ["Cellar list"] } }` lets `The home screen shows "…"` be judged only while "Cellar list" is on screen.
- `setupSteps` (`[{ "tap": { "text"?: string, "id"?: string }, "maxTries"?: 1-5 }]`): Run after launch, before any criterion: each taps its element while it is on screen, up to `maxTries` times (default 1). Use it to dismiss an update prompt, a consent banner or a "what's new" sheet.

To point the app at a test backend, or to turn a prompt off, use a launch URL the app reads (`"launchUrl": "myapp://home?env=test"`) or, on iOS, `launchEnv` from the account provider.

Like the iOS simulator, the emulator must be kept for verification only. In particular, never open it in T3 Code's Device panel: the panel's helper holds Android's one UI Automator session, so every screen read the verifier makes fails while it does. See [Devices for mobile verification](../../../../README.md#devices-for-mobile-verification).

## Onboarding a Third Repository (Zero Factory Source Edits)

1. Copy either `react-web-vite.preset.json` or `expo-ios-blank.preset.json` into your project configuration.
2. Update `presetId`, `buildCommand`, `targetUrl` / `bundleId`, and `appLinkSchemes`.
3. Leave `accountProvider.mode` and `login.mode` set to `"none"` for public apps, or configure `"script"` / `"http_fixture"` and secret names (never raw secret values) for authenticated apps.
4. Validate your preset with `PresetLoader.loadFile(...)` and bind it via `factory.plugins.bindProject` without editing any factory source code.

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
- `platform` (`"web" | "ios" | "android"`, required): Discriminator selecting the verifier plugin (`factory.verifier.web`, `factory.verifier.ios` or `factory.verifier.android`).
- `description` (string, optional): Human-readable summary.
- `buildCommand` (string): Command that produces the verifiable build artifact inside the target repo. Required for web. A mobile preset sets either `buildCommand` or `buildRecipe`; see [Mobile build fields](#mobile-build-fields).
- `accountProvider` (object, required):
  - `{ "mode": "none" }`: Default for public apps with no test-account backend.
  - `{ "mode": "script", "command": "...", "args": [...], "envSecretNames": [...], "timeoutMs": 15000 }`: Project-supplied setup script printing JSON `{ headers?, cookies?, launchEnv?, credentials? }`.
  - `{ "mode": "http_fixture", "endpointUrl": "http://...", "method": "POST", "authSecretName": "...", "timeoutMs": 15000 }`: Project-supplied HTTP fixture endpoint.
- `login` (object, required):
  - `{ "mode": "none" }`: Default for public apps; skips login cleanly.
  - `{ "mode": "credentials", "usernameSecretName": "...", "passwordSecretName": "...", "loginPath"?: "...", "usernameSelector"?: "...", "passwordSelector"?: "...", "submitSelector"?: "..." }`: Optional form login using secret names bound per project.
  - `{ "mode": "custom", "scriptCommand": "...", "args"?: [...], "envSecretNames"?: [...] }`: Project-supplied custom login step.
- `timeoutMs` (positive integer, optional): Timeout for browser or simulator verification steps.
- `tests` (object, optional): How the project runs a chosen set of its tests. Bug tickets need it: their fix must prove itself on the base and head commits (see [Bug-fix proof](#bug-fix-proof)).
  - `command` (string[], required): An argv, run without a shell. `{files}` expands to the test files and `{report}` to the path of the JUnit XML report the command must write, for example `["npx", "vitest", "run", "--reporter=junit", "--outputFile={report}", "{files}"]`.
  - `setupCommand` (string[], optional): Run first with network access and no registry credentials in each fresh checkout, for example `["pnpm", "install", "--frozen-lockfile"]`.
  - `timeoutMs` (positive integer, optional): Each command's time limit (defaults to 10 minutes).
- `errorTrackerBugs` (boolean, optional): Whether Sentry and Bugsnag items count as bug tickets (defaults to `true`). See [Bug-fix proof](#bug-fix-proof).

### Mobile Build Fields

Proof tests run offline. On macOS they can listen and connect locally. The system counts the Mac’s own interface addresses as local, including its loopback address. Linux gives them a private loopback interface. Web builds run offline and only the dependency install gets network access. Network-enabled steps can reach local services and are not limited to registry hosts.

Each phone build gets a private tools folder. The verifier removes it after success, failure or cancellation. This keeps changes to ordinary tool caches from reaching the next check. The verifier can still reuse a finished app for the same commit and settings.

Fresh Android checks take longer because Gradle has to resolve dependencies and prepare build tools again. To reduce repeat downloads, the server can fetch a limited set of public Android dependencies and Gradle distributions itself. It checks the published checksums and verifies each private copy. If a file is unavailable, Gradle uses its normal download process. The server keeps up to 2 GiB of these public files and removes the oldest first. CocoaPods, SwiftPM, npm, pnpm and Vite+ start with empty caches.

On Linux, if `/tmp` is memory-backed, set `TMPDIR` to a writable directory on local disk before starting the verifier server. Allow several GiB per concurrent phone build. A fresh Expo Android release build used about 3.24 GB for tools and 1.08 GB for the checkout and other temporary files. Larger apps may need more.

CocoaPods, Gradle and Xcode get network access without registry credentials. On macOS, **xcodebuild runs outside the sandbox** ([#116](https://github.com/ccdwyer/Anduril/issues/116)). Project setup warns you when the iOS Expo recipe or a direct `xcodebuild` step uses this path. The Xcode step has full access to the files and network available to the account running it on that Mac, including retained apps. Only build projects whose code and builders you trust, or use a computer that holds nothing private. Device control also runs outside the sandbox. See the build log and recipe for each step’s network and sandbox rules.

Both mobile platforms build the head in a fresh clone with a throwaway home folder. Before any build step, the verifier restores dependencies from the committed lockfile itself, so a build command must not install them. The restore runs, in this order and nothing else:

1. The locked install with install scripts off (`npm ci --ignore-scripts`, `pnpm install --frozen-lockfile --ignore-scripts`, and the Yarn and Bun equivalents).
2. For pnpm, `pnpm rebuild <names>` for the dependencies the repository allows to run install scripts: `onlyBuiltDependencies` and `allowBuilds: { name: true }` from `pnpm-workspace.yaml` or package.json's `pnpm` field, less `neverBuiltDependencies` and `allowBuilds: { name: false }`. Other dependencies' scripts never run. npm, Yarn and Bun have no such list, so no dependency script runs there.
3. The repository's own `postinstall` script, if package.json has one (for example `patch-package`).

- `buildRecipe` (object, optional): `{ "kind": "expo", "configuration": "Release" | "Debug" }` builds an Expo app with no build script in the repository. It runs `npx expo prebuild` when `ios/` or `android/` is not committed, then `pod install` and `xcodebuild` for the iOS Simulator, or `./gradlew assemble<Configuration>` for the emulator's ABI. A Debug build is the app's Debug native code with its JavaScript bundled in, built without dev tools on both platforms. It never asks a Metro server for code, so another app's Metro on the same machine cannot answer.
- `buildCommand` (string, optional): One command, or several joined by `&&`, each starting with `./gradlew`, `gradle`, `xcodebuild`, `pod`, `npx`, `expo`, `eas`, `node`, `npm`, `pnpm`, `yarn` or `bun`. No other shell syntax. A step may run only files in the checkout: a script named by an absolute path, by `..` or through a symlink that leaves the checkout is refused.
- `buildEnv` (record of string to string, optional): Extra variables for the restore and build, for example `{ "APP_VARIANT": "staging" }` to pick a flavor. Names the verifier sets itself (`PATH`, `HOME`, `NODE_OPTIONS`, `JAVA_HOME`, `DYLD_*`, `NPM_CONFIG_*` and similar) are refused.
- `privateRegistry` (object, optional): `{ "url": "https://npm.example.com/", "scope": "@example" }` lets the restore read a private registry. The token comes from the verifier's bound `REGISTRY_TOKEN` secret, never from the preset. It is readable only during the scripts-off install, from a private temporary file, and is removed from build logs. It works with npm and pnpm; Yarn and Bun are refused. The install uses a separate home that is removed before build scripts run. With a token present, the build is refused if the project supplies `.corepack.env`, `.pnpmfile.cjs` or `.pnpmfile.mjs`, if its `.npmrc` overrides Git or changes where or how credentials are sent, if its pnpm settings touch the network, if a lockfile fetches from the registry's host over plain http, or if the pnpm lockfile pins a Node runtime (`devEngines.runtime` or `engines.runtime` with `onFail: "download"`), which pnpm 10 would download during the install. The URL must be https, or http only for a registry on the same machine. The package manager itself can read the token while it installs, so bind a read-only token scoped to the packages the app needs.
- `verificationBudgetMs` (positive integer, optional): How long one verification of this platform may take, build included. Defaults to 20 minutes.

The verifier reads the app id from the built binary and refuses a build whose id differs from `bundleId` or `packageName`. Each build's whole log, with secrets removed, is attached to its verdicts.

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
- `simulatorDeviceName` (string, optional): The name that simulator must have (for example `"iPhone 17 Pro"`). The verifier checks it before it erases or uninstalls anything, and touches nothing if they differ.
- `simulatorUdid` (string, optional; required for a production binding): The simulator the verifier uses. Give it a simulator kept for verification only, never one open in T3 Code's Device panel or used by a person: the verifier reinstalls or erases it and drives it. It must appear in `xcrun simctl list devices` for the user that runs the verifier; otherwise the run is blocked before anything is touched. See [Devices for mobile verification](../../../../README.md#devices-for-mobile-verification).
- `wdaPort` (integer from 1024 to 65535, optional; needed for sign-in and setup steps): The port WebDriverAgent listens on for this simulator, always on `127.0.0.1`. Through it the verifier reads the screen, knows which app is in front, runs `setupSteps`, and signs in with `signIn` or `session`. Without it, sign-in is blocked with "Sign-in needs WebDriverAgent on iOS" and setup steps do not run. `anduril factory devices provision --platform ios` picks a free port and prints it with `simulatorUdid` and `simulatorDeviceName`; `--update-preset` writes all three into the project's iOS preset. Build WebDriverAgent once with `anduril factory devices wda build`. You do not start it yourself: when `wdaPort` and `simulatorUdid` name Anduril's simulator and nothing answers on the port, the verifier starts WebDriverAgent there before the build. A WebDriverAgent you started yourself on that port is used as it is. See [Get the machine ready for mobile verification](../../setup-from-terminal.md#5-get-the-machine-ready-for-mobile-verification).
- `bootTimeoutMs` (positive integer up to 1800000, optional): How long one simulator boot may take, apart from `timeoutMs` (defaults to 600000, 10 minutes). A boot that runs out is tried once more before the run is blocked, since a simulator idle for days can take minutes to boot the first time.
- `resetMode` (`"uninstall_reinstall" | "erase_boot"`, optional): State reset strategy between verification attempts.
- `derivedDataDir` (string, optional): Relative Xcode derived data directory (for example `"ios/build"`).
- `toolPaths` (record of string to string, optional): Explicit tool binary overrides (for example `{ "xcrun": "xcrun" }`). Never hardcode personal user home paths. Without `wdaPort`, `{ "argent": "argent" }` lets the verifier read the screen through the argent CLI instead; it cannot sign in or run setup steps that way.
- `sourcePaths` (string[], optional): Repository folders outside the app's own folder that the app also builds from, for example `["packages/ui"]`. The app's folder is the one above `ios/` in `appPath` or `derivedDataDir`. Anduril uses the app's folder and these to tell whether a change touches the app.

### Android-Specific Fields (`platform: "android"`)

- `packageName` (string, required): Application id of the APK the build makes.
- `apkPath` (string, optional): Relative path of the built APK (defaults to `android/app/build/outputs/apk/release/app-release.apk`).
- `emulatorSerial` (string, required unless `deviceId` is set): The emulator the verifier uses, for example `emulator-5580`. There is no default device.
- `emulatorAvdName` (string, optional): The AVD that serial must be. The verifier checks it before it uninstalls or clears anything, and touches nothing if they differ.
- `emulatorDriver` (`"adb"`, optional): `adb` is the driver that can read the screen, and the default. `"agent_device"` is accepted but blocks every run, since it cannot read the screen yet.
- `deviceId` (string, optional): Another name for the device serial, used when `emulatorSerial` is not set.
- `resetMode` (`"uninstall_reinstall" | "wipe_data"`, optional): State reset strategy between verification attempts.
- `appLinkSchemes` (string[], required) and `launchUrl` (string, optional): As on iOS.
- `toolPaths` (record of string to string, optional): Explicit tool binary overrides, for example `{ "adb": "adb" }`.
- `sourcePaths` (string[], optional): As on iOS, with the folder above `android/` in `apkPath`.

`anduril factory devices provision --platform android` creates an emulator and prints `emulatorSerial` and `emulatorAvdName` for it; `--update-preset` writes them into the project's Android preset.

### Mobile Screen Fields (`platform: "ios"` and `"android"`, all optional)

How the verifier knows the app has started and which screen is in front. See [What a mobile verdict may say](../../e/platforms/mobile-verdicts.md).

- `readyMarker` (`{ "texts"?: string[], "ids"?: string[] }`): The launch has finished once any of these texts, or an element with any of these accessibility ids (a React Native `testID`), is on screen. Without it, the launch has finished once the screen holds still and shows more than a splash.
- `screens` (record of screen name to marker): Markers for the screens criteria name. `"screens": { "home": { "texts": ["Item list"] } }` lets `The home screen shows "…"` be judged only while "Item list" is on screen.
- `setupSteps` (`[{ "tap": { "text"?: string, "id"?: string }, "maxTries"?: 1-5, "waitMs"?: 0-60000 }]`): Run after launch, before any criterion: each waits up to `waitMs` (default 5000) for its element to appear, then taps it while it is on screen, up to `maxTries` times (default 1). Use it to dismiss an update prompt, a consent banner or a "what's new" sheet, which often appear a moment after launch. A step whose element never appears says so in the verdicts, with what the screen showed instead.

To point the app at a test backend, or to turn a prompt off, use a launch URL the app reads (`"launchUrl": "myapp://home?env=test"`) or, on iOS, `launchEnv` from the account provider.

### Signing In on Mobile

A mobile app behind a sign-in screen can be checked signed in, in one of two ways. Either way the verifier signs in after launch and setup steps, and confirms the signed-in marker before it judges any criterion. If it cannot, every criterion is blocked with "Sign-in failed" and what the app showed.

**Use a dedicated test account on a test or development backend**, never a real person's account or a production backend. Sign-in and setup steps must not change data.

- `signIn` (`{ "usernameField", "secureField", "submitButton": { "text"?: string, "id"?: string }, "signedIn": marker, "failed"?: marker }`): Drives the sign-in screen with the account `login` names (`"mode": "credentials"` with `usernameSecretName` and `passwordSecretName`). The verifier types into the two fields (WebDriverAgent on iOS, adb on Android) and taps the button. `signedIn` is on screen once signed in. `failed` is on screen when the app refuses the account, so the verifier need not wait out its timeout. The password is only typed into a secure (masked) field.
- `session` (`{ "binding": string, "launchUrl"?: string, "launchEnv"?: string, "signedIn"?: marker }`): Starts the app already signed in, with a session token instead of the sign-in screen. `launchUrl` is a link with `{token}` where the token goes (`"myapp://account?session={token}"`). `launchEnv` names the variable the token is put in: an environment variable on iOS, or an intent string extra on Android. `signedIn` confirms the session took.
- `allowDataChangingTaps` (boolean): The verifier refuses a setup step or sign-in element whose label reads like it changes data (delete, remove, buy, pay, checkout, confirm order, unsubscribe, sign out, log out, and similar). The run is blocked before anything is tapped. Set this only when such a tap is truly harmless on the test backend.

Secrets are never in the preset. A mobile verifier has three secret slots: `SIGN_IN_USERNAME`, `SIGN_IN_PASSWORD` and `SESSION_TOKEN`. `login` and `session.binding` name the slots, and the project's plugin binding (`secretBindings`) maps each slot to a server-only variable on the server that runs verification. The variable must be scoped to the project, with the same scheme as intake secrets: `FACTORY_SECRET_<PROJECT>_<HASH8>__<NAME>`. `<PROJECT>` is the project id in upper case, with each run of other characters replaced by `_`. `<HASH8>` is the first 8 hex digits, in upper case, of the SHA-256 of the project id. A reference to any other variable resolves to nothing, so a project cannot use another project's secret. Bind a slot with `anduril factory verifier secrets set`, which prints the variable to set ([Set up Factory from a terminal](../../setup-from-terminal.md#bind-the-verifiers-secrets)). No secret value appears in a verdict, an observed summary, a stored accessibility tree or any other stored artifact. Each value is replaced with `[redacted]`, and a secure field's value is always redacted. When no sign-in is configured and a criterion names another screen while a sign-in screen is in front, that criterion is blocked with "A sign-in screen is in the way".

Like the iOS simulator, the emulator must be kept for verification only. In particular, never open it in T3 Code's Device panel: the panel's helper holds Android's one UI Automator session, so every screen read the verifier makes fails while it does. See [Devices for mobile verification](../../../../README.md#devices-for-mobile-verification).

## Onboarding a Third Repository (Zero Factory Source Edits)

1. Copy either `react-web-vite.preset.json` or `expo-ios-blank.preset.json` into your project configuration.
2. Update `presetId`, `buildCommand` or `buildRecipe`, `targetUrl` / `bundleId`, and `appLinkSchemes`.
3. Leave `accountProvider.mode` and `login.mode` set to `"none"` for public apps, or configure `"script"` / `"http_fixture"` and secret names (never raw secret values) for authenticated apps.
4. Add it with `anduril factory verifier add --preset <file>`, which validates it and turns the verifier on. For iOS or Android, then run `anduril factory devices provision --platform <ios|android> --update-preset` to give the preset a device. See [Set up Factory from a terminal](../../setup-from-terminal.md).

## Bug-fix proof

A request is a bug ticket when a project owner marks it as one, or when an automatic source says so: its GitHub issue carried the bug label at any point, or it came from an error tracker (Sentry or Bugsnag). The automatic sources stick: removing the label later does not undo it, because anyone who can triage the repository can remove a label. Under **Details** on the ticket in the Board, a project owner chooses **Automatic**, **Bug** or **Not a bug**, and that choice wins over the automatic sources; a manual push can also set `kind: "bug"`. The GitHub Issues source reads the label from `githubBugLabel` in its project binding (defaults to `bug`; `false` turns it off). To stop error-tracker items counting as bugs in a project, set `errorTrackerBugs: false` in any of its enabled verifier presets; an owner's **Bug** still counts. A change of marker or label applies the next time the build is verified. Its candidate verifies only when the fix is proven: the tests the change adds or edits, with their test-only support files (under `__tests__`, `__fixtures__`, `fixtures`, `test`, `tests` and similar folders), run on a clean checkout of the base commit and fail an assertion there, then run on a clean checkout of the head commit and pass. Only assertion failures count on the base; a file that does not load, a thrown error and a test with no assertions do not.

- **Disproven**: a case that failed on the base does not pass on the head. The candidate fails.
- **Unproven**: the change edits dependency or lockfiles, adds or edits no tests, nothing failed on the base, a run wrote no report, or no preset (or more than one, differing) sets `tests`. The candidate is blocked for a person.

Every enabled verifier preset that sets `tests` must set the same command. The result, tied to both commit SHAs, is shown with the candidate's verification.

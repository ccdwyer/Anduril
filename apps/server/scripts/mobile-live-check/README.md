# Mobile live check

`node apps/server/scripts/mobile-live-check.ts` runs the production mobile verifier (`makeProductionVerifierRunners`, with no injected drivers or inspectors) against a real iOS simulator and a real Android emulator, and prints each verdict next to the verdict a correct verifier gives. Run it on purpose, on a Mac with the mobile toolchains. It is never part of the test suite or CI.

It works only with devices it creates. It names them `anduril-live-check-<platform>-<random>`, never drives any other device, and deletes them when it ends: on success, on failure, and on Ctrl-C. Pass `--keep-devices` to keep them for inspection; it prints the commands that delete them.

Pass `--device-base-dir <Anduril data folder>` to verify instead on the simulator and emulator that `anduril factory devices provision` recorded there. The iOS verifier then starts Anduril's own WebDriverAgent build (`anduril factory devices wda build`) when it needs it, so `--wda` is not needed. In this mode the script creates and deletes no device; `anduril factory devices remove` does.

## Run

```sh
node apps/server/scripts/mobile-live-check.ts --platform android
node apps/server/scripts/mobile-live-check.ts --platform ios --wda ~/src/appium-ios/packages/webdriveragent
node apps/server/scripts/mobile-live-check.ts --platform both --wda ~/src/appium-ios/packages/webdriveragent --scenario home
node apps/server/scripts/mobile-live-check.ts --platform android --configuration Debug
node apps/server/scripts/mobile-live-check.ts --help
```

Needs:

- Android: the SDK (`ANDROID_HOME`, or the standard folder), `cmdline-tools/latest`, the emulator, and one installed system image for this CPU. The newest image is used unless `--android-image` names one.
- iOS: Xcode, an iOS simulator runtime, CocoaPods, and a checkout of [appium-ios](https://github.com/appium/appium-ios), whose [WebDriverAgent](https://github.com/appium/appium-ios/tree/main/packages/webdriveragent) folder `--wda` names. The script builds it for the new simulator and starts it on a free port.
- Node, pnpm and network access: the verifier restores the fixture's pnpm lockfile and generates its native projects with `expo prebuild`.

## What it does

1. Copies [fixture/](fixture) to a temporary folder and commits it the way an app repository keeps it, with no `node_modules`, `ios/` or `android/`. It has three heads: `main`; `renamed`, where the home heading says "Renamed list" instead of "Item list"; and `slow-start`, which shows a blank splash for 4 seconds first.
2. Creates each device: an AVD from the installed image, booted headless on a free port and checked to be that AVD; or a simulator on the newest iOS runtime, booted, with WebDriverAgent on a free port.
3. For each scenario in [scenarios.ts](scenarios.ts), checks out its head and calls the runner, which builds the fixture at that head exactly as the factory does, installs it, opens it at the scenario's link, and judges each criterion. The presets use the verifier's Expo recipe (`--configuration` picks Release or Debug) and set `buildEnv: { EXPO_PUBLIC_FLAVOR: "verifier" }`. Scenarios at a head already built reuse that build.
4. Prints a table of expected and actual verdicts, then the observed text of every wrong one, and removes everything it created.

Output goes to `artifacts/mobile-live-check/<time>/` (or `--out`): `table.txt`, `results.json`, one JSON per scenario with the run input and the runner's full output, `run.log`, and the emulator and WebDriverAgent logs. Builds keep their Gradle, CocoaPods, pnpm, Swift package and Node downloads in `--tool-cache` (a folder in the system temp directory by default), so a second run does not download them again. The exit code is 0 when every verdict is as expected, 1 when any is not, 2 when the run stopped early, and 130 after Ctrl-C (which still deletes the devices). On an M-series Mac, an Android run takes about 10 minutes with a warm cache.

## Scenarios

Each scenario is one verifier run at one head and one screen. Each of its checks states the verdict a correct verifier gives on a real device, and why; where only "never pass" can be promised, it lists every acceptable verdict. Add a screen to [fixture/App.tsx](fixture/App.tsx) (it opens at `livefixture://<screen>`) and a scenario that names it. A scenario's `preset` adds preset fields, such as `screens` or `setupSteps`, for its run. Its `secrets` are bound to the verifier for that run, as a project binds them. A check's `observedIncludes` requires the reason to say why. A run whose output or stored artifacts contain a bound value fails every one of its checks.

| Scenario                        | Screen                                 | What it proves                                                                   |
| ------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------- |
| `home`                          | home                                   | Visible text passes, missing or forbidden text fails, unchecked phrasing blocks  |
| `home-without-link`             | launched with no link                  | The app can be launched and read without a deep link                             |
| `renamed-heading`               | home, at the `renamed` head            | The build really is the head under test                                          |
| `media`                         | video and WebViews                     | Web text is judged truly (Android) or reported as not checked (iOS)              |
| `transparent-overlay`           | RN `Modal`, transparent                | The absence of text under a dimmed overlay is reported as not checked            |
| `opaque-modal`                  | RN `Modal`, opaque                     | Text under a modal is reported as not checked, whether expected or forbidden     |
| `slow-start`                    | home, after a 4 s splash               | The launch splash is waited out, never judged                                    |
| `update-interstitial`           | home under "Update required"           | Covered text blocks and names the update prompt; a named screen is not reached   |
| `update-interstitial-dismissed` | the same, with a setup step            | A preset setup step taps "Later" before judging                                  |
| `missing-screen`                | a link to a screen that does not exist | A named screen that is not in front blocks; an unnamed fail lists the texts      |
| `logged-error`                  | a screen that logs a console error     | A logged error is evidence, never a crash                                        |
| `render-error`                  | a screen that throws while rendering   | A crash fails the run and says why                                               |
| `build-setup`                   | build                                  | The patch, the allowed install script and buildEnv ran; a blocked script did not |
| `sign-in`                       | home behind a sign-in screen           | The verifier signs in with the bound test account, then judges home              |
| `sign-in-wrong-password`        | the same, with a wrong password        | A refused sign-in blocks with "Sign-in failed" and what the app said             |
| `sign-in-wall`                  | the same, with no sign-in configured   | A named screen behind a sign-in screen blocks and says a sign-in is in the way   |
| `session-link`                  | a link carrying a session code         | A bound session token in a deep link signs the app in                            |
| `new-version`                   | a full-screen "new version" view       | A full-screen view is read on top of the empty hosts drawn after it              |
| `new-version-closed`            | the same, with a setup step            | A setup step taps the view's close button                                        |
| `late-prompt`                   | home, with a prompt 3 s after launch   | A setup step waits for an element that appears late                              |
| `setup-step-never-seen`         | home, with a step for a missing prompt | A step whose element never appears says so, with what the screen showed          |

The sign-in form's password field has a show/hide icon button inside it, and the keyboard is up while sign-in types, as in most apps.

Both build configurations bundle the JavaScript without dev mode, so React Native's LogBox and redbox never appear in the live check: there `logged-error` only logs, and `render-error` crashes the app. The verifier's handling of LogBox (closing a notice or panel, failing on a redbox) is proven on trees captured from these two screens in a dev build, kept next to the verifier's tests.

## The fixture

An Expo SDK 58 / React Native 0.88 app, `dev.anduril.livefixture`, set up like a typical app repository: a `pnpm-lock.yaml`, `onlyBuiltDependencies` in [pnpm-workspace.yaml](fixture/pnpm-workspace.yaml), a `patch-package` postinstall with [one patch](fixture/patches), and no committed native projects. Two local packages in [fixture/packages](fixture/packages) show on the build screen whether the patch applied and which install scripts ran. The repository commits no build script; the verifier's recipe builds it. The folder is excluded from the server typecheck, lint, format and knip, because it builds with its own dependencies.

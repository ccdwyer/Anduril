# Android Emulator Verifier Plugin Guide (`E-4`)

This guide covers configuring and operating the independent Android Emulator verifier plugin (`factory.verifier.android`).

## Plugin Manifest & Capabilities

- **Plugin name:** `factory.verifier.android` (`1.0.0`)
- **Kind:** `verifier`
- **Capabilities:** `["android.emulator", "evidence.write"]`
- **Secret names:** `[]` (no Google Play / publication / EAS credentials)

## Supported Emulator Drivers

`AndroidEmulatorDriver` supports two host driver modes via `AndroidVerifierPresetConfig.emulatorDriver`:

1. **`adb`:** Drives local Android emulators directly using `adb` (`wait-for-device`, `install -r`, `am start`, `dumpsys activity activities`, `dumpsys window`, `uiautomator dump --windows`, `input keyevent KEYCODE_BACK`, `input swipe`, `exec-out screencap -p`).
2. **`agent_device`:** Cannot read the screen yet, so a run with it blocks without checking anything.

The verifier needs an emulator of its own. Android allows one UiAutomation client at a time, and the T3 Device panel's agent-device helper holds it while the panel is attached. A run blocks on a device where that helper is running, and never stops it.

Tool binaries default to `adb` / `agent-device` on `PATH` and can be overridden per preset via `toolPaths` — zero hardcoded local host paths.

## A Device Kept for Verification

Put the dedicated emulator's serial and `emulatorAvdName` in the preset, and never open it in T3 Code's Device panel. The verifier also reinstalls or clears the app before each check, which would undo whatever a person was doing on a shared emulator. See [Devices for mobile verification](../../../../README.md#devices-for-mobile-verification).

## Build Identity & Provenance (`platform: "android"`)

Before executing any check, `AndroidVerifierPlugin` verifies:

1. Exact git `headRevision` match (`head_mismatch` -> `blocked`).
2. Exact local `.apk` SHA-256 build identity (`android-apk-build:<24-hex>`) match (`build_mismatch` -> `blocked`).
3. Optional deep-link `launchUrl` scheme belongs to `appLinkSchemes`.

Every executed criterion records three 8-field `ArtifactBinding` proofs into `ArtifactStorePort`:

- `screenshot` (`image/png`)
- `accessibility_tree` (`application/json`, containing `platform: "android"`, `binaryKind: "android_emulator_apk"`, `resumedActivity`, `activityStack`, `backNavigation`, and UI hierarchy nodes)
- `crash_log` (`application/json`, containing crash reports, crash lines from the app's logcat, its other logcat errors, and layout issues)

## What a Screen Read Covers

- The first read waits until the app holds focus and two reads in a row match and show some text, and the preset's `readyMarker` if it has one (up to 10 s). A screen that keeps changing is judged on its last read, and the verdict says so. Which screen a criterion may be judged on, and what covered text means, is the same on iOS and Android: see [What a mobile verdict may say](mobile-verdicts.md).
- Only crash signs from the app's own process fail a run: an uncaught exception (`AndroidRuntime`), a native crash, or a crash-buffer report. Other error lines, which every release build logs, are kept as evidence.
- The screen is the focused window of `uiautomator dump --windows`; status and navigation bars are left out. A dialog or RN Modal is its own window, and Android leaves out what it covers, so text under one, or with one opening or closing during the read, is not checked either way.
- Toasts never appear in a dump, so a passing absence check does not show that no toast said that text.

## Android-Only Checks & Cross-Platform Verdict Isolation

- **Hardware & Gesture Back Navigation:** Criteria referencing Android Back navigation (`hardware back`, `gesture back`, `back navigation`, `KEYCODE_BACK`) invoke `session.navigateBack` and verify that the activity stack popped as expected (`poppedActivity === true`) and the resumed activity renders the expected state.
- **Strict Platform Isolation:** `AndroidVerifierPlugin` evaluates **only** criteria with `platform === "android"`. `IosVerifierPlugin` evaluates **only** `platform === "ios"`. An iOS verdict **never** satisfies an Android criterion, and an Android verdict **never** satisfies an iOS criterion.

> **External Gate Note (`E-4`):** Autonomous Wave 1/2 tests verify APK digesting, hardware/gesture Back navigation, 8-field `platform: "android"` artifact binding, and iOS/Android verdict isolation with deterministic fake drivers. Executing against a real booted Android Emulator host remains `PENDING_EXTERNAL` for the Milestone E exit gate.

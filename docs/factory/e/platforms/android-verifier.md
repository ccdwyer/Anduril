# Android Emulator Verifier Plugin Guide (`E-4`)

This guide covers configuring and operating the independent Android Emulator verifier plugin (`factory.verifier.android`).

## Plugin Manifest & Capabilities

- **Plugin name:** `factory.verifier.android` (`1.0.0`)
- **Kind:** `verifier`
- **Capabilities:** `["android.emulator", "evidence.write"]`
- **Secret names:** `[]` (no Google Play / publication / EAS credentials)

## Supported Emulator Drivers

`AndroidEmulatorDriver` supports two host driver modes via `AndroidVerifierPresetConfig.emulatorDriver`:

1. **`agent_device` (recommended on T3 Code hosts):** Drives qualified Android emulators through `device_open` / `agent-device` so operators can observe emulator sessions directly.
2. **`adb`:** Drives local Android emulators directly using `adb` (`wait-for-device`, `install -r`, `am start`, `dumpsys activity activities`, `input keyevent KEYCODE_BACK`, `input swipe`, `exec-out screencap -p`).

Tool binaries default to `adb` / `agent-device` on `PATH` and can be overridden per preset via `toolPaths` — zero hardcoded local host paths.

## Build Identity & Provenance (`platform: "android"`)

Before executing any check, `AndroidVerifierPlugin` verifies:

1. Exact git `headRevision` match (`head_mismatch` -> `blocked`).
2. Exact local `.apk` SHA-256 build identity (`android-apk-build:<24-hex>`) match (`build_mismatch` -> `blocked`).
3. Optional deep-link `launchUrl` scheme belongs to `appLinkSchemes`.

Every executed criterion records three 8-field `ArtifactBinding` proofs into `ArtifactStorePort`:

- `screenshot` (`image/png`)
- `accessibility_tree` (`application/json`, containing `platform: "android"`, `binaryKind: "android_emulator_apk"`, `resumedActivity`, `activityStack`, `backNavigation`, and UI hierarchy nodes)
- `crash_log` (`application/json`, containing crash reports, logcat errors, and layout issues)

## Android-Only Checks & Cross-Platform Verdict Isolation

- **Hardware & Gesture Back Navigation:** Criteria referencing Android Back navigation (`hardware back`, `gesture back`, `back navigation`, `KEYCODE_BACK`) invoke `session.navigateBack` and verify that the activity stack popped as expected (`poppedActivity === true`) and the resumed activity renders the expected state.
- **Strict Platform Isolation:** `AndroidVerifierPlugin` evaluates **only** criteria with `platform === "android"`. `IosVerifierPlugin` evaluates **only** `platform === "ios"`. An iOS verdict **never** satisfies an Android criterion, and an Android verdict **never** satisfies an iOS criterion.

> **External Gate Note (`E-4`):** Autonomous Wave 1/2 tests verify APK digesting, hardware/gesture Back navigation, 8-field `platform: "android"` artifact binding, and iOS/Android verdict isolation with deterministic fake drivers. Executing against a real booted Android Emulator host remains `PENDING_EXTERNAL` for the Milestone E exit gate.

# What a mobile verdict may say

The iOS and Android verifiers follow one rule: **a criterion may pass or fail only on the screen it is about.** When the verifier cannot tell that screen is in front, or cannot see the text, it blocks and says why, naming what was on screen. Both platforms give the same verdict for the same situation; where they still differ, it is listed below.

## The screen a criterion names

A criterion may name its screen: `The home screen shows "Item list"`, `The settings page shows "Dark mode" and does not show "Beta"`. `Shows "X"`, `The screen shows "X"` and `The app shows "X"` name none.

- With a marker for that screen in the preset's `screens`, the marker must be on screen, or the criterion blocks: _the settings screen was not reached; the app showed: "Item list", "Item number 1", …_.
- Without a marker, only the expected text itself confirms the screen. If it is not visible, the criterion blocks rather than fails, and the reason suggests adding a marker. So a criterion that names a screen fails only on a screen proven to be that one: add markers for the screens your criteria name.
- A criterion that names no screen is judged on the screen in front, as before. A fail lists the texts on screen, so a person can see what was judged.

## Before anything is judged

1. **Launch settles.** The verifier waits until the app is in front and two reads in a row match. A screen with no text, or only the app's name (a splash or launch screen), is not settled. With a `readyMarker`, the launch has settled only once the marker is on screen. If the app has not started within 10 seconds, every criterion blocks: _the app was still starting_.
2. **Setup steps run.** Each of the preset's `setupSteps` waits up to `waitMs` (default 5 seconds) for its element, then taps it while it is on screen, up to `maxTries` times, waiting for the screen to settle after each tap. If the element never appears, or is still there after its last try, the verdicts say so and list what the screen showed.

On Android, a `readyMarker` is waited for only when the app opens without a launch URL, because the link opens its own screen directly. On iOS the link is sent after the launch screen settles, so the marker applies to the screen before it.

## Covered text

- **Modals, alerts and dialog windows.** On iOS, WebDriverAgent lists only what a React Native `Modal` or an alert presents; the screen under it is hidden or missing. On Android a dialog or `Modal` is its own window, and the screen reader leaves out what it covers. So under any of them, text that is not on the modal itself is not checked either way: a criterion that expects it, or forbids it, blocks. What the modal itself shows is judged as usual.
- **Views drawn over text in the same window.** Text a later view may cover is not judged shown or absent: _"X" is on the screen but under another view …, not checked_. The verifier waits for a full-screen cover to clear if the only content in it or after it is a progress indicator. A page with a title and a busy button still settles normally. An empty full-screen view covers earlier text when content follows it (Android can list the contents beside their container). If the view is last, it could be a transparent React Native host for portals, toasts or debugging. The verifier checks the screenshot and refuses to count text whose entire frame is one colour. One flat label does not delay launch while other text is readable. The verifier samples each steady screen once during launch and checks the final screenshot separately. If the PNG cannot be decoded, the tree verdict stands. A patterned background or a bridge that lists the cover before the text can hide text without triggering this check. Pixel differences alone never prove text is present. A small view inside a text's frame, such as a show-password icon in a field, does not cover it. On Android each window's views are clipped to the window, so the keyboard covers only its own strip, and a window nothing in which is visible to the user is left out. On Android, `uiautomator` may leave a full-screen cover's container out of the tree and list its texts in reading order beside the screen it hides; the verifier stacks views by their `drawing-order`, not their order in the dump.
- **Interstitials.** When the expected text is not visible and the screen reads as an update prompt, a permission or consent prompt, or an onboarding screen, the criterion blocks and names it. The recognition is English only; in any other language the reason still lists the texts on screen.
- **System UI.** Another app or the system in front (a permission prompt, a notification banner on iOS, a crash or "not responding" dialog for another app) blocks with its name. The app's own crash or "isn't responding" dialog fails the run.

## Getting past what stands in the way

| What is in the way                                             | What to use                                                                                                                                                   |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A prompt the app shows at launch (update, consent, what's new) | A `setupSteps` entry that taps its dismiss button by text or accessibility id.                                                                                |
| A backend that forces an update or shows other live state      | Point the app at a test backend: a launch URL with a query the app reads (`myapp://home?env=test`), or, on iOS, launch environment from the account provider. |
| A system permission prompt                                     | A `setupSteps` entry that taps "Allow". Steps read the screen in front, SpringBoard's or the system dialog's included; this is not yet proven on a device.    |
| A slow first screen                                            | A `readyMarker` for it.                                                                                                                                       |

Launch environment: an iOS `accountProvider` of mode `script` or `http_fixture` may return `launchEnv`, which the verifier passes to the app at launch (`SIMCTL_CHILD_*`). Android has no launch environment yet; use the launch URL.

## Not covered yet

- **Physical phones.** Supporting them would need a device-claiming step (no simulator to create or erase), signed builds (an iOS development profile, or an installed debug keystore on Android), WebDriverAgent signed for the device, and a reset that does not wipe a person's phone. None of this exists; the verifiers refuse anything but a simulator or emulator the preset names.
- **Android "not responding".** A real API 36 capture is in the tests (`android/fixtures/api36-anr.windows.xml`); reproducing one needs only a hung main thread, no rooted image.

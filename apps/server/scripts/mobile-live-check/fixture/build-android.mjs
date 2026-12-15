// The verifier's build command for this fixture: a release APK for arm64 emulators.
import { spawnSync } from "node:child_process";

const result = spawnSync(
  "./gradlew",
  ["assembleRelease", "-PreactNativeArchitectures=arm64-v8a"],
  { cwd: "android", stdio: "inherit" },
);
process.exit(result.status ?? 1);

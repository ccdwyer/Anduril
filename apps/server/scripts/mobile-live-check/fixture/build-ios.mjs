// The verifier's build command for this fixture: a Release simulator app for arm64.
import { spawnSync } from "node:child_process";

const step = (command, args) => {
  const result = spawnSync(command, args, { cwd: "ios", stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
};
step("pod", ["install"]);
step("xcodebuild", [
  "-workspace", "LiveFixture.xcworkspace",
  "-scheme", "LiveFixture",
  "-configuration", "Release",
  "-sdk", "iphonesimulator",
  "-destination", "generic/platform=iOS Simulator",
  "-derivedDataPath", "build",
  "ARCHS=arm64",
  "build",
]);

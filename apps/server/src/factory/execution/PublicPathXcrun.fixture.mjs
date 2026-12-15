// A scripted simulator run as `xcrun`; the suite's WebDriverAgent reads the state it keeps. Its
// `launchctl list` and crash report are real iOS 27 captures (FIXTURE_IOS) renamed to the checkout
// app. FIXTURE_SIM: device (default), offline (it does not boot), or crash (the app dies after
// launch and leaves a crash report).
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const mode = process.env.FIXTURE_SIM ?? "device";
const device = process.env.FIXTURE_DEVICE;
const udid = process.env.FIXTURE_SIM_UDID;
const crashes = process.env.FIXTURE_CRASH_DIR;
const fixtures = process.env.FIXTURE_IOS;
NodeFS.mkdirSync(device, { recursive: true });
const at = (name) => NodePath.join(device, name);
const args = process.argv.slice(2);
NodeFS.appendFileSync(at("xcrun.log"), JSON.stringify(args) + "\n");

const bundleId = "com.example.checkout";
const fail = (message) => {
  process.stderr.write(message + "\n");
  process.exit(1);
};
const exists = (name) => NodeFS.existsSync(at(name));
const remove = (...names) => {
  for (const name of names) NodeFS.rmSync(at(name), { force: true });
};
// The captures are of the live-check app (LiveFixture, pid 51974).
const captured = (name, pid) =>
  NodeFS.readFileSync(NodePath.join(fixtures, name), "utf8")
    .replaceAll("dev.anduril.livefixture", bundleId)
    .replaceAll("LiveFixture", "Checkout")
    .replaceAll(/\b51974\b/g, pid);

if (args[0] !== "simctl") fail(`xcrun: error: unable to find utility "${args[0]}"`);
const [command, target, ...rest] = args.slice(1);
if (command !== "list" && target !== udid) fail(`Invalid device or device pair: ${target}`);

switch (command) {
  case "list":
    process.stdout.write(
      JSON.stringify({
        devices: {
          "com.apple.CoreSimulator.SimRuntime.iOS-26-0": [
            { udid, name: "iPhone 17 Pro", state: mode === "offline" ? "Shutdown" : "Booted" },
          ],
        },
      }),
    );
    break;
  case "bootstatus":
    if (mode === "offline") fail(`Unable to boot device ${udid}: the simulator did not start.`);
    process.stdout.write("Device already booted, nothing to do.\n");
    break;
  case "terminate":
    remove("pid", "crashed", "screen");
    break;
  case "privacy":
  case "keychain":
    break;
  case "openurl":
    // Sent to the running app, iOS first asks whether to open it there (wda-open-url-prompt).
    if (exists("pid") && !exists("crashed")) NodeFS.writeFileSync(at("screen"), "prompt");
    break;
  case "pbcopy":
    NodeFS.readFileSync(0);
    break;
  case "uninstall":
    remove("installed-page.html", "pid", "crashed", "screen");
    break;
  case "install": {
    const app = rest[0];
    if (!app || !NodeFS.existsSync(NodePath.join(app, "Info.plist")))
      fail(`An error was encountered processing the command: ${app} is not an app bundle.`);
    NodeFS.writeFileSync(
      at("installed-page.html"),
      NodeFS.readFileSync(NodePath.join(app, "index.html")),
    );
    break;
  }
  case "launch": {
    if (!exists("installed-page.html"))
      fail(`An error was encountered processing the command: ${bundleId} is not installed.`);
    const launches = exists("launches") ? Number(NodeFS.readFileSync(at("launches"), "utf8")) : 0;
    NodeFS.writeFileSync(at("launches"), String(launches + 1));
    const pid = 4321 + launches;
    NodeFS.writeFileSync(at("pid"), String(pid));
    // The app opens on its first screen; checkout://home leads to the heading.
    NodeFS.writeFileSync(at("screen"), "first");
    if (mode === "crash") {
      NodeFS.writeFileSync(at("crashed"), "");
      NodeFS.mkdirSync(crashes, { recursive: true });
      const stamp = new Date()
        .toISOString()
        .replace(/\..*$/, "")
        .replace("T", "-")
        .replaceAll(":", "");
      NodeFS.writeFileSync(
        NodePath.join(crashes, `Checkout-${stamp}.ips`),
        captured("crash-report.ips", String(pid)),
      );
    }
    process.stdout.write(`${bundleId}: ${pid}\n`);
    break;
  }
  case "io":
    // `io <udid> screenshot --type=png <file>`; the suite's WebDriverAgent sends its own.
    NodeFS.writeFileSync(rest.at(-1), NodeFS.readFileSync(process.env.FIXTURE_PNG));
    break;
  case "spawn": {
    if (rest.join(" ") !== "launchctl list") fail(`Unsupported spawn: ${rest.join(" ")}`);
    // A process that exits loses its row at once: on a simulator it was gone within 0.02 s of the crash.
    const alive = exists("pid") && !exists("crashed");
    const pid = alive ? NodeFS.readFileSync(at("pid"), "utf8") : "51974";
    const rows = captured("launchctl-list.txt", pid)
      .split("\n")
      .filter((row) => alive || !row.includes(`UIKitApplication:${bundleId}[`));
    process.stdout.write(rows.join("\n"));
    break;
  }
  default:
    NodeFS.appendFileSync(at("unknown.log"), JSON.stringify(args) + "\n");
    fail(`Unsupported simctl command: ${command}`);
}

// A scripted iOS Simulator run as `xcrun`; the suite's WebDriverAgent reads the state it keeps.
// FIXTURE_SIM: device (default), offline (the simulator does not boot), or crash (the app dies
// after launch and leaves a crash report).
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const mode = process.env.FIXTURE_SIM ?? "device";
const device = process.env.FIXTURE_DEVICE;
const udid = process.env.FIXTURE_SIM_UDID;
const crashes = process.env.FIXTURE_CRASH_DIR;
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
    remove("pid", "crashed");
    break;
  case "privacy":
  case "keychain":
  case "openurl":
    break;
  case "pbcopy":
    NodeFS.readFileSync(0);
    break;
  case "uninstall":
    remove("installed-page.html", "pid", "crashed");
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
    if (mode === "crash") {
      NodeFS.writeFileSync(at("crashed"), "");
      NodeFS.mkdirSync(crashes, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(crashes, `Checkout-${Date.now()}.ips`),
        `{"app_name":"Checkout","bundleID":"${bundleId}","pid":${pid}}\nException Type:  EXC_CRASH (SIGABRT)\n`,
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
    const app = (pid) => `${pid}\t0\tUIKitApplication:${bundleId}[a1b2][rb-legacy]`;
    const rows = ["PID\tStatus\tLabel", "60\t0\tcom.apple.SpringBoard"];
    if (exists("pid"))
      rows.push(app(exists("crashed") ? "-" : NodeFS.readFileSync(at("pid"), "utf8")));
    process.stdout.write(rows.join("\n") + "\n");
    break;
  }
  default:
    NodeFS.appendFileSync(at("unknown.log"), JSON.stringify(args) + "\n");
    fail(`Unsupported simctl command: ${command}`);
}

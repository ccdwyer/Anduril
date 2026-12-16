// Stands in for xcrun simctl, xcodebuild, git, adb, emulator, avdmanager, sdkmanager and java in
// MobileDevices tests. State lives in the JSON file FAKE_DEVICE_STATE names; every call is logged,
// with any variable a caller's environment should never pass on. "evil" stands for a program
// planted earlier on the caller's PATH.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const [tool, ...args] = process.argv.slice(2);
const statePath = process.env.FAKE_DEVICE_STATE;
const read = () => JSON.parse(NodeFS.readFileSync(statePath, "utf8"));
const write = (state) => NodeFS.writeFileSync(statePath, JSON.stringify(state, null, 2));
const change = (fn) => {
  const state = read();
  fn(state);
  write(state);
  return state;
};
const leaked = ["GIT_CONFIG_COUNT", "DEVELOPER_DIR", "FAKE_SERVER_SECRET"].filter(
  (name) => process.env[name],
);
NodeFS.appendFileSync(
  `${statePath}.calls`,
  `${[tool, ...args].join(" ")}${leaked.length ? ` [env ${leaked.join(" ")}]` : ""}\n`,
);
const flags = read().flags ?? {};
// Each running emulator, and the running WebDriverAgent, is its own file, so detached fakes
// never race other calls over the state file.
const runDir = `${statePath}.run`;
NodeFS.mkdirSync(runDir, { recursive: true });
const emulators = () =>
  Object.fromEntries(
    NodeFS.readdirSync(runDir)
      .filter((name) => name.startsWith("emulator-"))
      .map((serial) => [serial, NodeFS.readFileSync(NodePath.join(runDir, serial), "utf8")]),
  );
const running = (name) => NodeFS.existsSync(NodePath.join(runDir, name));
const out = (text) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
const fail = (text, code = 1) => {
  process.stderr.write(`${text}\n`);
  process.exit(code);
};
// Long-lived fakes stay up until the test's state says they are gone.
const stayUntil = (gone) => {
  const timer = setInterval(() => {
    if (gone()) {
      clearInterval(timer);
      process.exit(0);
    }
  }, 50);
};
const arg = (name) => args[args.indexOf(name) + 1];

switch (tool) {
  case "xcrun": {
    if (args[0] !== "simctl") fail(`unknown xcrun ${args.join(" ")}`);
    const [, command, ...rest] = args;
    const state = read();
    if (command === "list" && rest[0] === "devices") {
      out(
        JSON.stringify({ devices: { "com.apple.CoreSimulator.SimRuntime.iOS-27-0": state.sims } }),
      );
    } else if (command === "list" && rest[0] === "runtimes") {
      out(JSON.stringify({ runtimes: state.runtimes }));
    } else if (command === "list" && rest[0] === "devicetypes") {
      out(JSON.stringify({ devicetypes: state.devicetypes ?? [] }));
    } else if (command === "create") {
      if (flags.createDelayMs)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, flags.createDelayMs);
      const udid = `0000AAAA-0000-4000-8000-${String(state.sims.length + 1).padStart(12, "0")}`;
      change((next) =>
        next.sims.push({ udid, name: rest[0], state: "Shutdown", deviceTypeIdentifier: rest[1] }),
      );
      out(udid);
    } else if (command === "boot" || command === "shutdown") {
      change((next) => {
        const sim = next.sims.find((candidate) => candidate.udid === rest[0]);
        if (sim) sim.state = command === "boot" ? "Booted" : "Shutdown";
      });
    } else if (command === "bootstatus") {
      out("Device already booted");
    } else if (command === "delete") {
      change((next) => {
        next.sims = next.sims.filter((candidate) => candidate.udid !== rest[0]);
      });
    } else fail(`unknown simctl ${command}`);
    break;
  }
  case "xcodebuild": {
    if (args[0] === "-version") out("Xcode 27.0\nBuild version 27A266a");
    else if (args[0] === "build-for-testing") {
      if (flags.buildHang) {
        out("CompileC something");
        stayUntil(() => false);
        break;
      }
      const products = NodePath.join(arg("-derivedDataPath"), "Build", "Products");
      NodeFS.mkdirSync(products, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(products, "WebDriverAgentRunner_iphonesimulator27.0-arm64.xctestrun"),
        "<plist/>",
      );
      out("** TEST BUILD SUCCEEDED **");
    } else if (args[0] === "test-without-building") {
      NodeFS.writeFileSync(
        NodePath.join(runDir, "wda"),
        `${process.env.TEST_RUNNER_USE_PORT ?? ""}${process.env.FAKE_SERVER_SECRET ? " leaked" : ""}`,
      );
      process.on("SIGTERM", () => {
        NodeFS.rmSync(NodePath.join(runDir, "wda"), { force: true });
        process.exit(0);
      });
      stayUntil(() => !running("wda"));
    } else fail(`unknown xcodebuild ${args.join(" ")}`);
    break;
  }
  case "git": {
    while (args[0] === "-c") args.splice(0, 2);
    const at = args[0] === "-C" ? args[1] : process.cwd();
    const rest = args[0] === "-C" ? args.slice(2) : args;
    if (rest[0] === "clone") {
      const [url, dest] = rest.slice(-2);
      const project = NodePath.join(dest, "packages", "webdriveragent");
      NodeFS.mkdirSync(NodePath.join(project, "WebDriverAgent.xcodeproj"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(project, "package.json"), '{"version":"16.15.3"}');
      NodeFS.writeFileSync(NodePath.join(dest, ".fake-origin"), url);
      process.stderr.write("Receiving objects: 100% (10/10)\n");
    } else if (rest.join(" ") === "remote get-url origin") {
      out(NodeFS.readFileSync(NodePath.join(at, ".fake-origin"), "utf8"));
    } else if (rest[0] === "status") {
      out(flags.dirty ? " M packages/webdriveragent/WebDriverAgentLib/FBServer.m" : "");
    } else if (rest.join(" ") === "rev-parse HEAD") {
      out(flags.head ?? "0123456789abcdef0123456789abcdef01234567");
    } else fail(`unknown git ${args.join(" ")}`);
    break;
  }
  case "evil":
    fail("a program the caller planted ran");
    break;
  case "java":
    process.stderr.write('openjdk version "17.0.2" 2022-01-18\n');
    break;
  case "avdmanager": {
    if (args[0] === "create") {
      const name = arg("-n");
      const image = arg("-k");
      if (!read().images.includes(image)) fail(`Package path is not valid: ${image}`);
      const home = NodePath.join(process.env.HOME, ".android", "avd");
      NodeFS.mkdirSync(NodePath.join(home, `${name}.avd`), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(home, `${name}.avd`, "config.ini"), `image=${image}\n`);
      NodeFS.writeFileSync(
        NodePath.join(home, `${name}.ini`),
        `avd.ini.encoding=UTF-8\npath=${NodePath.join(home, `${name}.avd`)}\n`,
      );
      change((state) => state.avds.push(name));
    } else if (args[0] === "delete") {
      const home = NodePath.join(process.env.HOME, ".android", "avd");
      NodeFS.rmSync(NodePath.join(home, `${arg("-n")}.avd`), { recursive: true, force: true });
      NodeFS.rmSync(NodePath.join(home, `${arg("-n")}.ini`), { force: true });
      change((state) => {
        state.avds = state.avds.filter((name) => name !== arg("-n"));
      });
    } else fail(`unknown avdmanager ${args.join(" ")}`);
    break;
  }
  case "sdkmanager": {
    const image = arg("--install");
    out("[=====                                  ] 10% Downloading");
    out("[=======================================] 100% Unzipping");
    const [, api, tag, abi] = image.split(";");
    NodeFS.mkdirSync(NodePath.join(process.env.ANDROID_HOME, "system-images", api, tag, abi), {
      recursive: true,
    });
    change((state) => state.images.push(image));
    break;
  }
  case "emulator": {
    if (args[0] === "-list-avds") out(read().avds.join("\n"));
    else {
      const name = arg("-avd");
      const serial = `emulator-${arg("-port")}`;
      NodeFS.writeFileSync(NodePath.join(runDir, serial), name);
      process.on("SIGTERM", () => {
        NodeFS.rmSync(NodePath.join(runDir, serial), { force: true });
        process.exit(0);
      });
      stayUntil(() => !running(serial));
    }
    break;
  }
  case "adb": {
    const up = emulators();
    if (args[0] === "devices") {
      out(["List of devices attached", ...Object.keys(up).map((s) => `${s}\tdevice`)].join("\n"));
      break;
    }
    const serial = args[1];
    const rest = args.slice(2);
    if (!(serial in up)) fail(`adb: device '${serial}' not found`);
    if (rest.join(" ") === "emu avd name") out(`${up[serial]}\r\nOK`);
    else if (rest.join(" ") === "emu kill") NodeFS.rmSync(NodePath.join(runDir, serial));
    else if (rest.join(" ") === "shell getprop sys.boot_completed") out(flags.bootHang ? "0" : "1");
    break;
  }
  default:
    fail(`unknown fake tool ${tool}`);
}

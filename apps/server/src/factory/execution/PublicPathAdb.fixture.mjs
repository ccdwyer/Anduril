// A scripted emulator run as `adb`, answering with real API 36 output (FIXTURE_ANDROID) renamed to
// the checkout APK. FIXTURE_ADB: device (default), offline, crash (dies after start), overlay
// (only a system window shows the heading), anr (the not-responding dialog has focus), or headsup
// (a notification is drawn over the heading).
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

const mode = process.env.FIXTURE_ADB ?? "device";
const device = process.env.FIXTURE_DEVICE;
const fixtures = process.env.FIXTURE_ANDROID;
NodeFS.mkdirSync(device, { recursive: true });
const at = (name) => NodePath.join(device, name);
const args = process.argv.slice(2);
NodeFS.appendFileSync(at("adb.log"), JSON.stringify(args) + "\n");

const packageName = "com.example.checkout";
const pid = "4242";
const fail = (message) => {
  process.stderr.write(message + "\n");
  process.exit(1);
};
const exists = (name) => NodeFS.existsSync(at(name));
const running = () => exists("running") && !exists("crashed");

if (args[0] === "-s") args.splice(0, 2);
if (mode === "offline" || (mode === "disconnect-after-check" && args[0] !== "get-state"))
  fail("adb: device 'emulator-5554' not found");
// The driver single-quotes every argument after `shell`.
const unquote = (arg) =>
  arg.startsWith("'") && arg.endsWith("'") ? arg.slice(1, -1).replaceAll("'\\''", "'") : arg;
const [command, ...rest] = args;
const words = (command === "shell" || command === "exec-out" ? rest : args).map(unquote);
const line = words.join(" ");

// The page an APK carries: its zip's assets/index.html entry.
const apkPage = (apk) => {
  for (let at = 0; at + 30 <= apk.length && apk.readUInt32LE(at) === 0x04034b50;) {
    const size = apk.readUInt32LE(at + 18);
    const nameLength = apk.readUInt16LE(at + 26);
    const start = at + 30 + nameLength + apk.readUInt16LE(at + 28);
    const data = apk.subarray(start, start + size);
    if (apk.toString("utf8", at + 30, at + 30 + nameLength) === "assets/index.html")
      return (apk.readUInt16LE(at + 8) === 8 ? NodeZlib.inflateRawSync(data) : data).toString();
    at = start + size;
  }
  return "";
};
const heading = () => {
  const page = exists("installed-page.html") ? NodeFS.readFileSync(at("installed-page.html")) : "";
  return /<h1>([^<]*)<\/h1>/.exec(String(page))?.[1] ?? "";
};
const xmlText = (text) =>
  text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

// The captures are of the live-check app ("Live Fixture", pid 17574 or 7236, heading "Item
// list"); this emulator runs the checkout APK as pid 4242. Logcat pads the pid to five columns
// and its tag column shows the last 15 characters of the process name.
const captured = (name, { shown = heading() } = {}) =>
  NodeFS.readFileSync(NodePath.join(fixtures, name), "utf8")
    .replaceAll("dev.anduril.livefixture", packageName)
    .replaceAll("ril.livefixture", packageName.slice(-15))
    .replaceAll("Live Fixture", "Checkout")
    .replaceAll('text="Item list"', `text="${xmlText(shown)}"`)
    .replaceAll(/\b(?:17574|7236)\b/g, (found) => pid.padStart(found.length));

const screen = () => {
  if (!running()) return captured("api36-launcher.windows.xml");
  switch (mode) {
    case "anr":
      return captured("api36-anr.windows.xml");
    case "headsup":
      return captured("api36-headsup.windows.xml");
    case "overlay":
      // The app shows its name; only another package's notification, drawn over it, shows the heading.
      return captured("api36-headsup.windows.xml", { shown: "Checkout" }).replace(
        'text="fixtag"',
        `text="${xmlText(heading())}"`,
      );
    default:
      return captured("api36-home.windows.xml");
  }
};

const png = () => {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  // The captured emulator's screen.
  const [width, height] = [1080, 2400];
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height, 0xff);
  for (let y = 0; y < height; y++) rows[y * (width * 3 + 1)] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", NodeZlib.deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
};

// Toybox `ps` right-aligns the pid under its header, as in api36-ps-panel-session.txt.
const ps = (column) =>
  [
    `  PID ${column}`,
    `    1 ${column === "ARGS" ? "/system/bin/init second_stage" : "init"}`,
    ...(running() ? [` ${pid} ${packageName}`] : []),
  ].join("\n") + "\n";

switch (true) {
  case command === "wait-for-device" || command === "start-server":
    break;
  case command === "get-state":
    process.stdout.write("device\n");
    break;
  case command === "devices":
    process.stdout.write("List of devices attached\nemulator-5554\tdevice\n\n");
    break;
  case command === "install": {
    const apk = args.at(-1);
    if (!apk || !NodeFS.existsSync(apk))
      fail(`adb: failed to stat ${apk}: No such file or directory`);
    NodeFS.copyFileSync(apk, at("installed.apk"));
    NodeFS.writeFileSync(at("installed-page.html"), apkPage(NodeFS.readFileSync(apk)));
    process.stdout.write("Performing Streamed Install\nSuccess\n");
    break;
  }
  case command === "uninstall":
    for (const name of ["installed.apk", "installed-page.html", "running", "crashed"])
      NodeFS.rmSync(at(name), { force: true });
    process.stdout.write("Success\n");
    break;
  case /^pm clear /.test(line):
    process.stdout.write("Success\n");
    break;
  case /^am start /.test(line): {
    if (!exists("installed-page.html"))
      fail(`Error: Activity not started, unable to resolve Intent`);
    NodeFS.writeFileSync(at("running"), String(Date.now()));
    if (mode === "crash") NodeFS.writeFileSync(at("crashed"), "");
    process.stdout.write(
      `Starting: Intent { act=android.intent.action.VIEW dat=checkout://home/... pkg=${packageName} }\nStatus: ok\nLaunchState: COLD\nActivity: ${packageName}/.MainActivity\nTotalTime: 412\nWaitTime: 415\nComplete\n`,
    );
    break;
  }
  case /^am force-stop /.test(line):
    NodeFS.rmSync(at("running"), { force: true });
    break;
  case /^dumpsys activity/.test(line): {
    // Captured with the launcher on top; with the app running it is the app's record instead.
    const stack = captured("api36-dumpsys-activity.txt");
    process.stdout.write(
      running()
        ? stack.replaceAll(
            "com.google.android.apps.nexuslauncher/.NexusLauncherActivity",
            `${packageName}/.MainActivity`,
          )
        : stack,
    );
    break;
  }
  case /^dumpsys window/.test(line):
    // The not-responding dialog takes focus; a heads-up notification or the status bar does not.
    process.stdout.write(
      captured(
        !running()
          ? "api36-dumpsys-window-launcher.txt"
          : mode === "anr"
            ? "api36-dumpsys-window-anr.txt"
            : "api36-dumpsys-window.txt",
      ),
    );
    break;
  case /^ps -A -o PID,NAME$/.test(line):
    process.stdout.write(ps("NAME"));
    break;
  case /^ps -A -o PID,ARGS$/.test(line):
    process.stdout.write(ps("ARGS"));
    break;
  case /^input /.test(line):
    break;
  case /^screencap/.test(line):
    process.stdout.write(png());
    break;
  case /^uiautomator dump/.test(line):
    process.stdout.write(screen());
    break;
  case /^date /.test(line):
    process.stdout.write(`${Math.floor(Date.now() / 1000)}\n`);
    break;
  case /^logcat .*-b crash/.test(line): {
    if (!exists("crashed")) break;
    const log = captured("api36-crash.logcat.txt");
    process.stdout.write(log.slice(log.indexOf("--------- beginning of crash")));
    break;
  }
  case /^logcat .*--pid=/.test(line):
    // A healthy release build's own error lines: ART's jdwp notice, ashmem, MediaCodec, Mesa.
    if (running()) process.stdout.write(captured("api36-launch.logcat.txt"));
    break;
  default:
    NodeFS.appendFileSync(at("unknown.log"), JSON.stringify(args) + "\n");
}

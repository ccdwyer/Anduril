// A scripted Android emulator run as `adb`; its UI dump shows the heading of the installed APK.
// FIXTURE_ADB: device (default), offline (no emulator), crash (dies after start), overlay (only a
// system overlay shows the heading), anr (a not-responding dialog has focus, away from the
// heading), or headsup (a notification is drawn over the heading).
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

const mode = process.env.FIXTURE_ADB ?? "device";
const device = process.env.FIXTURE_DEVICE;
NodeFS.mkdirSync(device, { recursive: true });
const at = (name) => NodePath.join(device, name);
const args = process.argv.slice(2);
NodeFS.appendFileSync(at("adb.log"), JSON.stringify(args) + "\n");

const packageName = "com.example.checkout";
const app = `${packageName}/.MainActivity`;
const launcher = "com.android.launcher3/.Launcher";
const fail = (message) => {
  process.stderr.write(message + "\n");
  process.exit(1);
};
const exists = (name) => NodeFS.existsSync(at(name));
const running = () => exists("running") && !exists("crashed");

if (args[0] === "-s") args.splice(0, 2);
if (mode === "offline") fail("error: device 'emulator-5554' not found");
// The driver single-quotes every argument after `shell`.
const unquote = (arg) =>
  arg.startsWith("'") && arg.endsWith("'") ? arg.slice(1, -1).replaceAll("'\\''", "'") : arg;
const [command, ...rest] = args;
const words = (command === "shell" || command === "exec-out" ? rest : args).map(unquote);
const line = words.join(" ");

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
  const [width, height] = [1080, 1920];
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
  if (!running() || !exists("installed-page.html")) return null;
  const page = NodeFS.readFileSync(at("installed-page.html"), "utf8");
  return /<h1>([^<]*)<\/h1>/.exec(page)?.[1] ?? "";
};
const escape = (text) =>
  text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
const dump = () => {
  const text = heading();
  const owner = text === null ? "com.android.launcher3" : packageName;
  const node = (attrs, children = "") =>
    `<node index="0" text="${escape(attrs.text ?? "")}" resource-id="" class="${attrs.className}" package="${attrs.owner ?? owner}" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" visible-to-user="true" bounds="${attrs.bounds}"${children ? `>${children}</node>` : " />"}`;
  const inner =
    text === null
      ? node({ className: "android.widget.TextView", text: "Home", bounds: "[48,96][400,160]" })
      : mode === "overlay"
        ? node({
            className: "android.widget.TextView",
            text: "Checkout",
            bounds: "[48,200][1032,320]",
          }) +
          node({
            className: "android.widget.TextView",
            text,
            bounds: "[48,40][1032,96]",
            owner: "com.android.systemui",
          })
        : node({ className: "android.widget.TextView", text, bounds: "[48,200][1032,320]" });
  // Another window, drawn after the app's: its own root in the dump.
  const label = (owner, value, bounds) =>
    node({ className: "android.widget.TextView", text: value, bounds, owner });
  const windows =
    heading() === null
      ? ""
      : mode === "anr"
        ? node(
            {
              className: "android.widget.FrameLayout",
              bounds: "[96,780][984,1220]",
              owner: "android",
            },
            label("android", "Checkout isn't responding", "[96,820][984,900]") +
              label("android", "Close app", "[96,1000][984,1080]") +
              label("android", "Wait", "[96,1100][984,1180]"),
          )
        : mode === "headsup"
          ? node(
              {
                className: "android.widget.FrameLayout",
                bounds: "[0,0][1080,360]",
                owner: "com.android.systemui",
              },
              label("com.android.systemui", "Payment received", "[48,220][1032,300]"),
            )
          : "";
  return `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${node({ className: "android.widget.FrameLayout", bounds: "[0,0][1080,1920]" }, inner)}${windows}</hierarchy>\nUI hierchary dumped to: /dev/tty\n`;
};

switch (true) {
  case command === "wait-for-device" || command === "start-server":
    break;
  case command === "get-state":
    process.stdout.write("device\n");
    break;
  case command === "devices":
    process.stdout.write("List of devices attached\nemulator-5554\tdevice\n");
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
  case /^am start /.test(line) || /^monkey /.test(line): {
    if (!exists("installed-page.html"))
      fail(`Error: Activity not started, unable to resolve Intent`);
    NodeFS.writeFileSync(at("running"), String(Date.now()));
    if (mode === "crash") NodeFS.writeFileSync(at("crashed"), "");
    process.stdout.write(
      `Starting: Intent { act=android.intent.action.VIEW pkg=${packageName} }\nStatus: ok\nLaunchState: COLD\nActivity: ${app}\nTotalTime: 412\nWaitTime: 415\nComplete\n`,
    );
    break;
  }
  case /^am force-stop /.test(line):
    NodeFS.rmSync(at("running"), { force: true });
    break;
  case /^dumpsys activity/.test(line): {
    const top = running() ? app : launcher;
    process.stdout.write(
      `ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)\n  mResumedActivity: ActivityRecord{7d1c u0 ${top} t12}\n  Hist #0: ActivityRecord{7d1c u0 ${top} t12}\n`,
    );
    break;
  }
  case /^dumpsys window/.test(line): {
    // The not-responding dialog takes focus; a heads-up notification or an overlay does not.
    const focus = !running()
      ? launcher
      : mode === "anr"
        ? `Application Not Responding: ${packageName}`
        : app;
    process.stdout.write(
      `WINDOW MANAGER WINDOWS (dumpsys window windows)\n  mCurrentFocus=Window{5e8a1c u0 ${focus}}\n  mFocusedApp=ActivityRecord{7d1c u0 ${app} t12}\n`,
    );
    break;
  }
  case /^ps\b/.test(line):
    process.stdout.write(`PID NAME\n1 init\n${running() ? `4242 ${packageName}\n` : ""}`);
    break;
  case /^pidof /.test(line):
    if (!running()) process.exit(1);
    process.stdout.write("4242\n");
    break;
  case /^input /.test(line):
    break;
  case /^screencap/.test(line):
    process.stdout.write(png());
    break;
  case /^uiautomator dump/.test(line):
    process.stdout.write(dump());
    break;
  case /^date /.test(line):
    process.stdout.write(`${Math.floor(Date.now() / 1000)}\n`);
    break;
  case /^logcat /.test(line):
    if (mode === "crash" && exists("crashed") && words.includes("crash"))
      process.stdout.write(
        `--------- beginning of crash\n12-13 06:30:00.000  4242  4242 E AndroidRuntime: FATAL EXCEPTION: main\n12-13 06:30:00.000  4242  4242 E AndroidRuntime: Process: ${packageName}, PID: 4242\n12-13 06:30:00.000  4242  4242 E AndroidRuntime: java.lang.IllegalStateException: Checkout failed to start\n`,
      );
    break;
  default:
    NodeFS.appendFileSync(at("unknown.log"), JSON.stringify(args) + "\n");
}

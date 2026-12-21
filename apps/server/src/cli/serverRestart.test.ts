// oxlint-disable effecttsgo/node-builtin-import -- A restart replaces the process, so it needs a process of its own.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { canReplaceProcess } from "./serverRestart.ts";

const windows = HostProcess.Platform.defaultValue() === "win32";
const program = `
  import * as NodeFS from "node:fs";
  import { isolateFactoryEnvironment, serverValue } from "../factory/ServerEnvironment.ts";
  import { isRestart, replaceProcess, takeRestartNote } from "./serverRestart.ts";
  const home = process.argv[2];
  const again = isRestart();
  if (again && home.endsWith("stopped")) process.exit(3);
  const note = takeRestartNote();
  isolateFactoryEnvironment();
  const line = {
    again, note, pid: process.pid, args: process.argv.slice(3),
    secret: serverValue("T3CODE_FACTORY_NEW_TOKEN"),
    visible: Object.keys(process.env).filter((name) => process.env[name].includes("canary") || name === "ANDURIL_RESTART"),
    left: NodeFS.readdirSync(home).filter((name) => name === "restart"),
    other: process.env.OTHER,
  };
  NodeFS.appendFileSync(home + "/seen", JSON.stringify(line) + "\\n");
  if (!again) {
    if (home.endsWith("missing")) process.execPath = "/nowhere/node";
    replaceProcess(home, process.env, { port: 4321, undo: undefined });
  }
`;

const run = (folder: string) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "restart-"));
  const home = NodePath.join(root, folder);
  NodeFS.mkdirSync(home);
  const file = NodeURL.fileURLToPath(
    new URL(`./restart-probe-${process.pid}.mjs`, import.meta.url),
  );
  try {
    NodeFS.writeFileSync(file, program);
    const child = NodeChildProcess.spawnSync(process.execPath, [file, home, "--port", "4321"], {
      env: {
        ANDURIL_FACTORY_NEW_TOKEN: "canary",
        T3CODE_FACTORY_NEW_TOKEN: "canary",
        OTHER: "kept",
      },
      encoding: "utf8",
    });
    return {
      pid: child.pid,
      status: child.status,
      output: child.stdout + child.stderr,
      seen: NodeFS.readFileSync(NodePath.join(home, "seen"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
      left: NodeFS.readdirSync(home).toSorted(),
      note: NodeFS.existsSync(NodePath.join(home, "restart"))
        ? NodeFS.readFileSync(NodePath.join(home, "restart"), "latin1")
        : undefined,
    };
  } finally {
    NodeFS.rmSync(file, { force: true });
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
};

it.skipIf(windows)(
  "starts again in the same process and hands its private settings on unseen",
  () => {
    const { pid, status, output, seen, left } = run("home");
    const start = {
      pid,
      args: ["--port", "4321"],
      secret: "canary",
      visible: [],
      left: [],
      other: "kept",
    };
    expect(seen).toEqual([
      { again: false, ...start },
      { again: true, note: { port: 4321, undo: null }, ...start },
    ]);
    expect({ status, output, left }).toEqual({ status: 0, output: "", left: ["seen"] });
  },
);

it.skipIf(windows)("leaves no settings on disk when the program cannot start again", () => {
  const { status, seen, left } = run("missing");
  expect(status).toBe(1);
  expect(seen).toHaveLength(1);
  expect(left).toEqual(["seen"]);
});

it.skipIf(windows)(
  "leaves nothing readable when it is stopped before it reads its settings",
  () => {
    const { status, left, note } = run("stopped");
    expect({ status, left }).toEqual({ status: 3, left: ["restart", "seen"] });
    expect(note).not.toContain("canary");
  },
);

it("leaves the restart to the person on Windows", () => {
  expect(canReplaceProcess("win32")).toBe(false);
});

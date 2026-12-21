// oxlint-disable effecttsgo/node-builtin-import -- A restart replaces the process, so it needs a process of its own.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { vi } from "vite-plus/test";
import { canReplaceProcess, restartBlocked, takeRestartNote } from "./serverRestart.ts";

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
      home,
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
    const { home, pid, status, output, seen, left } = run("home");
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
      { again: true, note: { home, port: 4321, undo: null }, ...start },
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

const bin = NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url));

/** Runs the real program the way a restart does, and notes the environment its children would get. */
const runReal = (
  prepare: (home: string) => { readonly args: readonly string[]; readonly handed?: string },
) => {
  const home = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "restart-real-")),
  );
  const probe = NodeURL.fileURLToPath(
    new URL(`./restart-real-${process.pid}.mjs`, import.meta.url),
  );
  const watch = NodePath.join(home, "watch.mjs");
  const log = NodePath.join(home, "environments");
  try {
    const { args, handed } = prepare(home);
    NodeFS.writeFileSync(
      watch,
      `import * as NodeFS from "node:fs";
      const note = () => NodeFS.appendFileSync(${JSON.stringify(log)},
        JSON.stringify(Object.keys(process.env).filter((name) => name.endsWith("_RESTART"))) + "\\n");
      const execve = process.execve;
      if (process.argv[1] !== ${JSON.stringify(probe)}) {
        process.execve = (...all) => { note(); return execve.apply(process, all); };
        process.on("exit", note);
      }`,
    );
    NodeFS.writeFileSync(
      probe,
      `import { replaceProcess } from "./serverRestart.ts";
      process.argv = [process.argv[0], ${JSON.stringify([bin, ...args]).slice(1, -1)}];
      replaceProcess(${JSON.stringify(home)}, process.env, { port: 4321, undo: undefined });`,
    );
    const child = NodeChildProcess.spawnSync(
      process.execPath,
      ["--import", watch, ...(handed === undefined ? [probe] : [bin, ...args])],
      {
        env: {
          PATH: process.env.PATH,
          HOME: home,
          ANDURIL_ENV_ADOPTED: "1",
          ...(handed === undefined ? {} : { ANDURIL_RESTART: handed }),
        },
        encoding: "utf8",
        // A start that should have failed must not keep the test waiting.
        timeout: 30_000,
      },
    );
    return {
      status: child.status,
      output: child.stdout + child.stderr,
      environments: NodeFS.readFileSync(log, "utf8").trim().split("\n"),
      choice: NodeFS.existsSync(NodePath.join(home, "web-checks")),
      left: NodeFS.existsSync(NodePath.join(home, "restart")),
    };
  } finally {
    NodeFS.rmSync(probe, { force: true });
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
};

it.skipIf(windows)("goes back once when the new start fails before the server runs", () => {
  const { status, output, environments, choice, left } = runReal((home) => {
    NodeFS.writeFileSync(NodePath.join(home, "web-checks"), "web");
    NodeFS.writeFileSync(NodePath.join(home, "taken"), "");
    return { args: ["serve", "--base-dir", NodePath.join(home, "taken")] };
  });
  expect(status).toBe(1);
  expect(output.split("The new setting was put back.")).toHaveLength(2);
  // Once before it goes back and once at its end: neither name is there for a child.
  expect(environments).toEqual(["[]", "[]"]);
  expect({ choice, left }).toEqual({ choice: false, left: false });
});

it.skipIf(windows)("stops with one sentence when it cannot read its notes", () => {
  const secret = NodeCrypto.randomUUID();
  const { status, output, environments, choice, left } = runReal((home) => {
    NodeFS.writeFileSync(NodePath.join(home, "web-checks"), "web");
    const key = NodeCrypto.randomBytes(32);
    const iv = NodeCrypto.randomBytes(12);
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
    const file = NodePath.join(home, "restart");
    NodeFS.writeFileSync(
      file,
      Buffer.concat([
        cipher.update(JSON.stringify({ port: secret, settings: { T3CODE_FACTORY_X: secret } })),
        cipher.final(),
      ]),
    );
    return {
      args: ["serve", "--base-dir", home],
      handed: [...[key, iv, cipher.getAuthTag()].map((part) => part.toString("hex")), file].join(
        ":",
      ),
    };
  });
  expect(status).toBe(1);
  expect(output).toContain("could not read its restart notes. Your setting is saved.");
  expect(output).not.toContain(secret);
  expect(output).not.toMatch(/Schema|Expected|settings/);
  expect(environments).toEqual(["[]"]);
  expect({ choice, left }).toEqual({ choice: true, left: true });
});

it.skipIf(windows)(
  "opens nothing but its own regular file and deletes nothing it cannot read",
  () => {
    const home = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "restart-")),
    );
    const at = (name: string) => NodePath.join(home, name);
    try {
      NodeFS.writeFileSync(at("precious"), "kept");
      NodeFS.mkdirSync(at("link"));
      NodeFS.symlinkSync(at("precious"), at("link/restart"));
      NodeFS.mkdirSync(at("folder/restart"), { recursive: true });
      for (const file of ["precious", "link/restart", "folder/restart", "gone/restart"]) {
        vi.stubEnv(
          "ANDURIL_RESTART",
          ["00".repeat(32), "00".repeat(12), "00".repeat(16), at(file)].join(":"),
        );
        expect(takeRestartNote(), file).toBe("unreadable");
        expect(process.env.ANDURIL_RESTART).toBeUndefined();
      }
      expect(NodeFS.readFileSync(at("precious"), "utf8")).toBe("kept");
      expect(NodeFS.lstatSync(at("link/restart")).isSymbolicLink()).toBe(true);
      expect([
        restartBlocked(at("folder")),
        restartBlocked(at("link")),
        restartBlocked(home),
      ]).toEqual([true, false, false]);
    } finally {
      vi.unstubAllEnvs();
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  },
);

it("leaves the restart to the person on Windows", () => {
  expect(canReplaceProcess("win32")).toBe(false);
});

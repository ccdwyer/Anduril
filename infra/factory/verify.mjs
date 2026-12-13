// Offline. Never resolve a live environment or start, stop or inspect containers.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-infra-"));
const path = (name) => NodePath.join(root, name);
const run = (file, args) =>
  NodeChildProcess.execFileSync(file, args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
const setup = () => run(process.execPath, ["bootstrap.mjs"]);
const compose = (...args) =>
  JSON.parse(run("docker", ["compose", ...args, "config", "--format", "json"]));
try {
  for (const name of NodeFS.readdirSync(import.meta.dirname)) {
    if (/\.(yaml|json|sh)$/.test(name) || name === "bootstrap.mjs")
      NodeFS.copyFileSync(NodePath.join(import.meta.dirname, name), path(name));
  }
  setup();
  const state = path(".state");
  const read = (name) => NodeFS.readFileSync(NodePath.join(state, name), "utf8").trim();
  const initial = NodeFS.readdirSync(state).map((name) => [name, read(name)]);
  setup();
  NodeAssert.equal(NodeFS.statSync(state).mode & 0o777, 0o700);
  for (const [name, content] of initial) NodeAssert.ok(content === read(name));
  const env = NodeUtil.parseEnv(read("app.env"));
  const db = new URL(env.T3CODE_FACTORY_QUEUE_POSTGRES_URL);
  NodeAssert.ok(
    db.username === "factory_queue" &&
      read("queue.sql").includes(db.password) &&
      db.password !== read("postgres-admin"),
  );
  NodeAssert.ok(
    read("nats.conf").includes(env.T3CODE_FACTORY_NATS_TOKEN) &&
      read("nats-url").includes(env.T3CODE_FACTORY_NATS_TOKEN),
  );
  NodeAssert.ok(read("redis.conf").includes(new URL(env.T3CODE_FACTORY_REDIS_URL).password));
  const s3 = JSON.parse(env.T3CODE_FACTORY_SNAPSHOT_S3);
  const sfu = NodeUtil.parseEnv(read("sfu.env"));
  NodeAssert.ok(read("signaling.conf").includes("Bearer " + sfu.FACTORY_LIVE_SFU_TOKEN));
  NodeAssert.ok(read("media.yaml").includes('webrtcAdditionalHosts: ["127.0.0.1"]'));
  const base = compose();
  NodeAssert.equal(Object.keys(base.services).length, 8);
  NodeAssert.ok(!base.services.media && !base.services.signaling);
  const all = compose("--profile", "sfu");
  const objects = all.services.objects.environment;
  NodeAssert.ok(
    objects.AWS_SECRET_ACCESS_KEY === s3.secretAccessKey &&
      objects.AWS_ACCESS_KEY_ID === s3.accessKeyId &&
      objects.S3_BUCKET === s3.bucket,
  );
  const ports = [];
  for (const service of Object.values(all.services)) {
    NodeAssert.match(service.image, /@sha256:[a-f0-9]{64}$/);
    NodeAssert.equal(Object.keys(service.networks).length, 1);
    for (const port of service.ports ?? []) {
      NodeAssert.equal(port.host_ip, "127.0.0.1");
      ports.push(port.published + "/" + port.protocol);
    }
  }
  NodeAssert.deepEqual(
    ports.sort(),
    [
      "15432/tcp",
      "14222/tcp",
      "16379/tcp",
      "19000/tcp",
      "13000/tcp",
      "14318/tcp",
      "18889/tcp",
      "18189/udp",
    ].sort(),
  );
  run("sh", ["-n", "stream.sh"]);
  const queries = JSON.parse(NodeFS.readFileSync(path("queue.json"), "utf8")).panels.map(
    (panel) => panel.targets[0].expr,
  );
  NodeAssert.deepEqual(queries, [
    "sum by (state) (factory_queue_jobs)",
    "max(factory_queue_oldest_wait_seconds)",
    "min(factory_queue_available) or vector(0)",
  ]);
  NodeFS.rmSync(path(".state/app.env"));
  NodeAssert.throws(setup);
  console.log(
    "Offline Factory checks passed for default and SFU profiles, credential reuse and loopback bindings.",
  );
} finally {
  NodeFS.rmSync(root, { recursive: true, force: true });
}

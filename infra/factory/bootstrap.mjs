// Offline setup only. No Docker daemon access, database changes or service startup.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

const secret = () => NodeCrypto.randomBytes(32).toString("hex");
const root = import.meta.dirname;
const state = NodePath.join(root, ".state");
const names = [
  "app.env",
  "sfu.env",
  "postgres-admin",
  "queue.sql",
  "nats.conf",
  "nats-url",
  "redis.conf",
  "objects.env",
  "grafana-admin",
  "media.yaml",
  "signaling.conf",
];

async function generate(path) {
  const pg = secret(),
    nats = secret(),
    redis = secret(),
    storage = secret(),
    token = secret(),
    media = secret();
  const bucket = "factory-artifacts";
  const accessKeyId = NodeCrypto.randomBytes(10).toString("hex");
  const s3 = {
    endpoint: "http://127.0.0.1:19000",
    bucket,
    region: "us-east-1",
    accessKeyId,
    secretAccessKey: storage,
  };
  // The enclosing directory is owner-only. Files bind-mounted into containers
  // must also be readable by their individual unprivileged service accounts.
  const write = async (name, text) => {
    const target = NodePath.join(path, name);
    await NodeFSP.writeFile(target, text + "\n", { flag: "wx", mode: 0o600 });
    await NodeFSP.chmod(target, name.endsWith(".env") ? 0o600 : 0o444);
  };
  await write(
    "app.env",
    [
      "T3CODE_FACTORY_QUEUE_POSTGRES_URL=postgresql://factory_queue:" +
        pg +
        "@127.0.0.1:15432/factory_queue",
      "T3CODE_FACTORY_NATS_URL=nats://127.0.0.1:14222",
      "T3CODE_FACTORY_NATS_TOKEN=" + nats,
      "T3CODE_FACTORY_REDIS_URL=redis://default:" + redis + "@127.0.0.1:16379",
      "T3CODE_FACTORY_SNAPSHOT_S3='" + JSON.stringify(s3) + "'",
      "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=http://127.0.0.1:14318/v1/metrics",
    ].join("\n"),
  );
  await write(
    "sfu.env",
    "FACTORY_LIVE_SFU_URL=http://127.0.0.1:18889\nFACTORY_LIVE_SFU_TOKEN=" + token,
  );
  await write("postgres-admin", secret());
  await write(
    "queue.sql",
    `CREATE ROLE factory_queue LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${pg}';
CREATE DATABASE factory_queue OWNER factory_queue;
REVOKE ALL ON DATABASE factory_queue FROM PUBLIC;`,
  );
  await write("grafana-admin", secret());
  await write(
    "nats.conf",
    `port: 4222
http: "127.0.0.1:8222"
authorization { token: "${nats}" }
jetstream {
 store_dir: "/data"
 max_file_store: 2GB
 max_memory_store: 128MB
}`,
  );
  await write("nats-url", "nats://" + nats + "@nats:4222");
  await write(
    "redis.conf",
    `bind 0.0.0.0
protected-mode yes
requirepass ${redis}
maxmemory 128mb
maxmemory-policy noeviction
save ""
appendonly no`,
  );
  await write(
    "objects.env",
    `AWS_ACCESS_KEY_ID=${accessKeyId}
AWS_SECRET_ACCESS_KEY=${storage}
S3_BUCKET=${bucket}`,
  );
  await write(
    "media.yaml",
    `logLevel: warn
rtsp: false
rtmp: false
hls: false
srt: false
moq: false
webrtc: true
webrtcLocalUDPAddress: :18189
webrtcIPsFromInterfaces: false
webrtcAdditionalHosts: ["127.0.0.1"]
authInternalUsers:
  - user: signaling
    pass: "${media}"
    permissions:
      - action: publish
      - action: read
paths:
  "~^factory-[a-f0-9]{32}$": {}`,
  );
  const auth = Buffer.from("signaling:" + media).toString("base64");
  await write(
    "signaling.conf",
    `server {
  listen 8080;
  access_log off;
  client_max_body_size 256k;
  location ~ "^/factory-[a-f0-9]{32}/(whip|whep)(/[A-Za-z0-9._~-]+)?$" {
    if ($http_authorization != "Bearer ${token}") { return 401; }
    if ($request_method !~ ^(POST|PATCH|OPTIONS|DELETE)$) { return 405; }
    proxy_set_header Authorization "Basic ${auth}";
    proxy_set_header Host $http_host;
    proxy_pass http://media:8889;
  }
  location / { return 404; }
}`,
  );
}

const existing = await NodeFSP.lstat(state).catch((error) => {
  if (error.code !== "ENOENT") throw error;
  return null;
});
if (existing) {
  if (!existing.isDirectory() || (existing.mode & 0o077) !== 0)
    throw new Error("Expected a private .state directory.");
  for (const name of names) {
    const file = await NodeFSP.lstat(NodePath.join(state, name));
    if (!file.isFile() || file.size === 0 || (file.mode & 0o022) !== 0)
      throw new Error("Incomplete or unsafe .state. Restore the original credentials.");
  }
  console.log("Reusing existing Factory credentials.");
} else {
  const dir = await NodeFSP.mkdtemp(NodePath.join(root, ".bootstrap-"));
  try {
    await generate(dir);
    await NodeFSP.rename(dir, state);
    console.log("Created private Factory credentials in .state.");
  } finally {
    await NodeFSP.rm(dir, { force: true, recursive: true });
  }
}

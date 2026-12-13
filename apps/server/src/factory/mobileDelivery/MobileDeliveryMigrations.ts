import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/** Independent SQLite migration ledger for mobile delivery (roadmap M6-1). */
export const FACTORY_MOBILE_DELIVERY_MIGRATIONS_TABLE = "factory_mobile_delivery_sql_migrations";

const migration0001 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A row exists only for a build our own submit path started from a clean checkout at `revision`.
  yield* sql`
    CREATE TABLE factory_mobile_artifacts (
      eas_build_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(eas_build_id)) > 0),
      platform TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
      candidate_build_id TEXT NOT NULL CHECK (length(trim(candidate_build_id)) > 0),
      revision TEXT NOT NULL CHECK (length(revision) = 40),
      profile TEXT NOT NULL CHECK (length(trim(profile)) > 0),
      status TEXT NOT NULL CHECK (status IN ('building', 'built', 'rejected')),
      sha256 TEXT CHECK (sha256 IS NULL OR length(sha256) = 64),
      runtime_version TEXT,
      native_fingerprint TEXT,
      app_build_version TEXT,
      artifact_url TEXT,
      rejected_reason TEXT,
      submitted_at_ms INTEGER NOT NULL CHECK (submitted_at_ms >= 0),
      completed_at_ms INTEGER,
      CHECK (status != 'built' OR (sha256 IS NOT NULL AND completed_at_ms IS NOT NULL)),
      CHECK (status != 'rejected' OR rejected_reason IS NOT NULL)
    )
  `;
  yield* sql`
    CREATE INDEX factory_mobile_artifacts_lookup
    ON factory_mobile_artifacts (revision, platform, sha256)
    WHERE status = 'built'
  `;
  yield* sql`
    CREATE INDEX factory_mobile_artifacts_by_build_version
    ON factory_mobile_artifacts (platform, app_build_version)
    WHERE status = 'built'
  `;
});

const migration0002 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The intended device and exactly what it must report to count as installed.
  yield* sql`
    CREATE TABLE factory_mobile_deliveries (
      delivery_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(delivery_id)) > 0),
      route TEXT NOT NULL CHECK (route IN ('build', 'update')),
      platform TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
      device_id TEXT NOT NULL CHECK (length(trim(device_id)) > 0),
      revision TEXT NOT NULL CHECK (length(revision) = 40),
      eas_build_id TEXT NOT NULL REFERENCES factory_mobile_artifacts (eas_build_id),
      expected_update_id TEXT,
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      CHECK ((route = 'update') = (expected_update_id IS NOT NULL))
    )
  `;
  // What a device said it was running. Receipts from other devices are kept but never count.
  yield* sql`
    CREATE TABLE factory_mobile_device_receipts (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_id TEXT NOT NULL UNIQUE CHECK (length(trim(receipt_id)) > 0),
      delivery_id TEXT NOT NULL REFERENCES factory_mobile_deliveries (delivery_id),
      device_id TEXT NOT NULL CHECK (length(trim(device_id)) > 0),
      platform TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
      running_revision TEXT CHECK (running_revision IS NULL OR length(running_revision) = 40),
      native_build_version TEXT NOT NULL CHECK (length(trim(native_build_version)) > 0),
      runtime_version TEXT,
      update_id TEXT,
      reported_at_ms INTEGER NOT NULL CHECK (reported_at_ms >= 0),
      received_at_ms INTEGER NOT NULL CHECK (received_at_ms >= 0)
    )
  `;
  yield* sql`
    CREATE INDEX factory_mobile_device_receipts_by_delivery
    ON factory_mobile_device_receipts (delivery_id, device_id, seq)
  `;
});

const migration0003 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Server-issued links: only the token's hash is stored, and resolving checks expiry and revocation.
  yield* sql`
    CREATE TABLE factory_mobile_install_links (
      link_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(link_id)) > 0),
      delivery_id TEXT NOT NULL REFERENCES factory_mobile_deliveries (delivery_id),
      token_sha256 TEXT NOT NULL UNIQUE CHECK (length(token_sha256) = 64),
      target_url TEXT NOT NULL CHECK (target_url LIKE 'https://%'),
      issued_at_ms INTEGER NOT NULL CHECK (issued_at_ms >= 0),
      expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms > issued_at_ms),
      revoked_at_ms INTEGER,
      opened_count INTEGER NOT NULL DEFAULT 0 CHECK (opened_count >= 0),
      last_opened_at_ms INTEGER
    )
  `;
});

const migration0004 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A delivery made for a request: whose proof gates its links, and whose devices may read it.
  yield* sql`ALTER TABLE factory_mobile_deliveries ADD COLUMN request_id TEXT`;
  yield* sql`ALTER TABLE factory_mobile_deliveries ADD COLUMN created_by_actor_id TEXT`;
  yield* sql`ALTER TABLE factory_mobile_deliveries ADD COLUMN device_subject TEXT`;
  // Why the last open of a live link was refused, e.g. its build no longer reads verified.
  yield* sql`ALTER TABLE factory_mobile_install_links ADD COLUMN refused_reason TEXT`;
  yield* sql`ALTER TABLE factory_mobile_install_links ADD COLUMN refused_at_ms INTEGER`;
});

const migration0005 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The device owner's project actor: a link dies when that person leaves the project.
  yield* sql`ALTER TABLE factory_mobile_deliveries ADD COLUMN device_actor_id TEXT`;
});

const migration0006 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Bundle id / application id: a receipt from another app never counts, whatever its build number.
  yield* sql`ALTER TABLE factory_mobile_artifacts ADD COLUMN app_identifier TEXT`;
  yield* sql`ALTER TABLE factory_mobile_device_receipts ADD COLUMN app_identifier TEXT`;
});

const MOBILE_DELIVERY_MIGRATIONS = {
  "1_MobileArtifacts": migration0001,
  "2_MobileDeliveryReceipts": migration0002,
  "3_MobileInstallLinks": migration0003,
  "4_MobileDeliveryRequestBinding": migration0004,
  "5_MobileDeliveryDeviceActor": migration0005,
  "6_MobileAppIdentifier": migration0006,
};

const loader = Migrator.fromRecord(MOBILE_DELIVERY_MIGRATIONS);

const LATEST_MOBILE_DELIVERY_MIGRATION_ID = Math.max(
  ...Object.keys(MOBILE_DELIVERY_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

export const hasPendingFactoryMobileDeliveryMigrations = Effect.fn(
  "hasPendingFactoryMobileDeliveryMigrations",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FACTORY_MOBILE_DELIVERY_MIGRATIONS_TABLE}
  `;
  if (ledger.length === 0) return true;
  const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM factory_mobile_delivery_sql_migrations
  `;
  return (latest?.id ?? 0) < LATEST_MOBILE_DELIVERY_MIGRATION_ID;
});

export const runFactoryMobileDeliveryMigrations = Effect.fn("runFactoryMobileDeliveryMigrations")(
  function* () {
    if (!(yield* hasPendingFactoryMobileDeliveryMigrations())) return [];
    return yield* run({ loader, table: FACTORY_MOBILE_DELIVERY_MIGRATIONS_TABLE });
  },
);

// @effect-diagnostics-next-line nodeBuiltinImport:off -- AES-256-GCM encryption and SHA-256 fingerprints for credential vault.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Encrypted file vault persistence with 0600 atomic writes.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Vault parent directory path handling.
import * as NodePath from "node:path";

import {
  type CredentialRecordView,
  type CredentialStatus,
  OrgCredentialId,
  ProjectId,
  type Sha256Hex,
  SteeringAuthorId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { AuditLogPort } from "../../e/ports/AuditLogPort.ts";
import {
  type ActiveCredentialSessionRegistration,
  type AssertCredentialForEffectInput,
  type CredentialEffectCheckResult,
  CredentialStatusPort,
  CredentialStatusPortError,
  type ResolvedActiveSecret,
  type RevokeCredentialInput,
  type RevokeCredentialResult,
  type RotateCredentialInput,
  type RotateCredentialResult,
} from "../../e/ports/CredentialStatusPort.ts";

const isCredentialStatusPortError = Schema.is(CredentialStatusPortError);

const sha256Hex = (value: string): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

const SecretMapSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const encodeSecretMapSync = Schema.encodeSync(SecretMapSchema);
const decodeSecretMapSync = Schema.decodeUnknownSync(SecretMapSchema);

const EncryptedEnvelopeSchema = Schema.fromJsonString(
  Schema.Struct({
    v: Schema.Literal(1),
    ivHex: Schema.String,
    tagHex: Schema.String,
    ciphertextHex: Schema.String,
  }),
);
const encodeEnvelopeSync = Schema.encodeSync(EncryptedEnvelopeSchema);
const decodeEnvelopeSync = Schema.decodeUnknownSync(EncryptedEnvelopeSchema);

export type CredentialSecretBackendKind =
  | "encrypted_file"
  | "os_keychain"
  | "operator_env"
  | "in_memory";

/**
 * Pluggable secret storage backend for `CredentialVaultManager`.
 * Plaintext secrets live strictly inside the configured backend and NEVER in SQLite.
 */
export interface CredentialSecretBackend {
  readonly kind: CredentialSecretBackendKind;
  readonly putSecret: (
    backendKey: string,
    plaintext: string,
  ) => Effect.Effect<void, CredentialStatusPortError>;
  readonly getSecret: (
    backendKey: string,
  ) => Effect.Effect<Option.Option<string>, CredentialStatusPortError>;
  readonly deleteSecret: (backendKey: string) => Effect.Effect<void, CredentialStatusPortError>;
}

export interface OsKeychainAdapter {
  readonly getPassword: (service: string, account: string) => Promise<string | null>;
  readonly setPassword: (service: string, account: string, secret: string) => Promise<void>;
  readonly deletePassword: (service: string, account: string) => Promise<boolean>;
}

export function makeInMemorySecretBackend(): CredentialSecretBackend {
  const store = new Map<string, string>();
  return {
    kind: "in_memory",
    putSecret: (backendKey, plaintext) =>
      Effect.sync(() => {
        store.set(backendKey, plaintext);
      }),
    getSecret: (backendKey) => Effect.sync(() => Option.fromNullishOr(store.get(backendKey))),
    deleteSecret: (backendKey) =>
      Effect.sync(() => {
        store.delete(backendKey);
      }),
  };
}

export interface EncryptedFileSecretBackendOptions {
  readonly filePath: string;
  /** 64-character hex-encoded 256-bit AES key. */
  readonly masterKeyHex: string;
}

/**
 * AES-256-GCM authenticated encrypted file vault backend (`0o600` atomic temp+rename writes).
 * Plaintext secrets never touch disk unencrypted.
 */
export function makeEncryptedFileSecretBackend(
  options: EncryptedFileSecretBackendOptions,
): CredentialSecretBackend {
  const keyBytes = Buffer.from(options.masterKeyHex, "hex");
  const ensureKeyValid = () => {
    if (keyBytes.length !== 32) {
      throw new Error("Encrypted file vault masterKeyHex must decode to exactly 32 bytes.");
    }
  };

  const readAllSync = (): Record<string, string> => {
    ensureKeyValid();
    if (!NodeFS.existsSync(options.filePath)) {
      return {};
    }
    const raw = NodeFS.readFileSync(options.filePath, "utf8");
    const envelope = decodeEnvelopeSync(raw);
    const decipher = NodeCrypto.createDecipheriv(
      "aes-256-gcm",
      keyBytes,
      Buffer.from(envelope.ivHex, "hex"),
    );
    decipher.setAuthTag(Buffer.from(envelope.tagHex, "hex"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertextHex, "hex")),
      decipher.final(),
    ]).toString("utf8");
    return { ...decodeSecretMapSync(plaintext) };
  };

  const writeAllSync = (records: Record<string, string>): void => {
    ensureKeyValid();
    const dir = NodePath.dirname(options.filePath);
    NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const iv = NodeCrypto.randomBytes(12);
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", keyBytes, iv);
    const serialized = encodeSecretMapSync(records);
    const ciphertext = Buffer.concat([cipher.update(serialized, "utf8"), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const encoded = encodeEnvelopeSync({
      v: 1,
      ivHex: iv.toString("hex"),
      tagHex: authTag.toString("hex"),
      ciphertextHex: ciphertext.toString("hex"),
    });
    const tmpPath = `${options.filePath}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
    NodeFS.writeFileSync(tmpPath, encoded, { encoding: "utf8", mode: 0o600 });
    NodeFS.renameSync(tmpPath, options.filePath);
  };

  const wrap = <A>(
    operation: string,
    thunk: () => A,
  ): Effect.Effect<A, CredentialStatusPortError> =>
    Effect.try({
      try: thunk,
      catch: (cause) =>
        new CredentialStatusPortError({
          reason: "store",
          message: `Encrypted file backend ${operation} failed: ${String(cause)}`,
        }),
    });

  return {
    kind: "encrypted_file",
    putSecret: (backendKey, plaintext) =>
      wrap("putSecret", () => {
        const current = readAllSync();
        current[backendKey] = plaintext;
        writeAllSync(current);
      }),
    getSecret: (backendKey) =>
      wrap("getSecret", () => {
        const current = readAllSync();
        return Option.fromNullishOr(current[backendKey]);
      }),
    deleteSecret: (backendKey) =>
      wrap("deleteSecret", () => {
        const current = readAllSync();
        if (backendKey in current) {
          delete current[backendKey];
          writeAllSync(current);
        }
      }),
  };
}

export function makeOsKeychainSecretBackend(options: {
  readonly serviceName?: string;
  readonly adapter: OsKeychainAdapter;
}): CredentialSecretBackend {
  const serviceName = options.serviceName ?? "t3.factory.credentials";
  const wrap = <A>(
    operation: string,
    thunk: () => Promise<A>,
  ): Effect.Effect<A, CredentialStatusPortError> =>
    Effect.tryPromise({
      try: thunk,
      catch: (cause) =>
        new CredentialStatusPortError({
          reason: "store",
          message: `OS keychain backend ${operation} failed: ${String(cause)}`,
        }),
    });

  return {
    kind: "os_keychain",
    putSecret: (backendKey, plaintext) =>
      wrap("setPassword", () => options.adapter.setPassword(serviceName, backendKey, plaintext)),
    getSecret: (backendKey) =>
      wrap("getPassword", () => options.adapter.getPassword(serviceName, backendKey)).pipe(
        Effect.map((value) => Option.fromNullishOr(value)),
      ),
    deleteSecret: (backendKey) =>
      wrap("deletePassword", () => options.adapter.deletePassword(serviceName, backendKey)).pipe(
        Effect.asVoid,
      ),
  };
}

export function makeOperatorEnvSecretBackend(options: {
  readonly getEnv: () => Readonly<Record<string, string | undefined>>;
  readonly prefix?: string;
}): CredentialSecretBackend {
  const prefix = options.prefix ?? "FACTORY_SECRET_";
  const overrides = new Map<string, string>();
  const envVarForKey = (backendKey: string): string => {
    const normalized = backendKey.replace(/[^a-zA-Z0-9]+/g, "_").toUpperCase();
    return `${prefix}${normalized}`;
  };

  return {
    kind: "operator_env",
    putSecret: (backendKey, plaintext) =>
      Effect.sync(() => {
        overrides.set(backendKey, plaintext);
      }),
    getSecret: (backendKey) =>
      Effect.sync(() => {
        const direct = overrides.get(backendKey);
        if (direct !== undefined) return Option.some(direct);
        const env = options.getEnv();
        const fromDirectKey = env[backendKey];
        if (fromDirectKey !== undefined && fromDirectKey.length > 0) {
          return Option.some(fromDirectKey);
        }
        const fromPrefixed = env[envVarForKey(backendKey)];
        return fromPrefixed !== undefined && fromPrefixed.length > 0
          ? Option.some(fromPrefixed)
          : Option.none();
      }),
    deleteSecret: (backendKey) =>
      Effect.sync(() => {
        overrides.delete(backendKey);
      }),
  };
}

export interface CredentialRevocationReconcileInput {
  readonly credentialId: OrgCredentialId;
  readonly projectId: ProjectId;
  readonly secretName: string;
  readonly reason: string;
  readonly actorId: SteeringAuthorId;
  readonly revokedAtMs: number;
}

export type CredentialRevocationReconciler = (
  input: CredentialRevocationReconcileInput,
) => Effect.Effect<number>;

export interface CredentialRevocationRecord {
  readonly revocationId: number;
  readonly credentialId: OrgCredentialId;
  readonly projectId: ProjectId;
  readonly secretName: string;
  readonly reason: string;
  readonly revokedBy: SteeringAuthorId;
  readonly revokedAtMs: number;
  readonly terminatedSessionsCount: number;
  readonly reconciliationTriggeredCount: number;
}

export interface CredentialVaultManagerOptions {
  /** Pluggable backend storing secret bytes outside SQLite (defaults to in-memory backend). */
  readonly backend?: CredentialSecretBackend;
  /** Optional hook triggered on revocation to reconcile in-flight `claimed`/`ambiguous` effects. */
  readonly onRevokeReconcile?: CredentialRevocationReconciler;
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
}

interface CredentialVersionRow {
  readonly credential_id: string;
  readonly project_id: string;
  readonly secret_name: string;
  readonly version: number;
  readonly status: CredentialStatus;
  readonly fingerprint_sha256: string;
  readonly backend_kind: string;
  readonly backend_key: string;
  readonly grace_until_ms: number | null;
  readonly created_by: string;
  readonly created_at_ms: number;
  readonly rotated_at_ms: number | null;
  readonly revoked_at_ms: number | null;
}

interface RevocationRow {
  readonly revocation_id: number;
  readonly credential_id: string;
  readonly project_id: string;
  readonly secret_name: string;
  readonly reason: string;
  readonly revoked_by: string;
  readonly revoked_at_ms: number;
  readonly terminated_sessions_count: number;
  readonly reconciliation_triggered_count: number;
}

interface CachedHotSecret {
  readonly credentialId: OrgCredentialId;
  readonly projectId: ProjectId;
  readonly secretName: string;
  readonly version: number;
  readonly secretValue: string;
}

const mapVaultStoreError =
  (operation: string) =>
  (cause: unknown): CredentialStatusPortError =>
    isCredentialStatusPortError(cause)
      ? cause
      : new CredentialStatusPortError({
          reason: "store",
          message: `${operation} failed: ${String(cause)}`,
        });

const rowToView = (row: CredentialVersionRow): CredentialRecordView => ({
  credentialId: OrgCredentialId.make(row.credential_id),
  projectId: ProjectId.make(row.project_id),
  secretName: TrimmedNonEmptyString.make(row.secret_name),
  version: row.version,
  status: row.status,
  fingerprintSha256: row.fingerprint_sha256,
  rotatedAtMs: row.rotated_at_ms,
  revokedAtMs: row.revoked_at_ms,
});

const cacheKeyFor = (projectId: ProjectId, secretName: string): string =>
  `${projectId}\0${secretName}`;

/**
 * E-6 SQLite-backed credential vault manager implementing `CredentialStatusPort`.
 * Plaintext secrets live strictly in the configured backend; rotations hot-swap atomically and
 * revocations immediately block outbound claims, terminate active sessions, and trigger reconciliation.
 */
export class CredentialVaultManager extends Context.Service<
  CredentialVaultManager,
  CredentialStatusPort["Service"] & {
    readonly getRevocationHistory: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<CredentialRevocationRecord>, CredentialStatusPortError>;
  }
>()("t3/factory/org/credentials/CredentialVaultManager") {}

const make = Effect.fn("CredentialVaultManager.make")(function* (
  options: CredentialVaultManagerOptions = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const backend = options.backend ?? makeInMemorySecretBackend();
  const constructedAuditLog = yield* Effect.serviceOption(AuditLogPort);

  // Hot-swap active secret cache updated atomically on rotate and evicted immediately on revoke.
  const activeSecretCache = new Map<string, CachedHotSecret>();
  // In-memory termination callbacks keyed by sessionId (session metadata is also persisted in SQLite).
  const activeSessionCallbacks = new Map<
    string,
    {
      readonly credentialId: OrgCredentialId;
      readonly onTerminate?: () => Effect.Effect<void>;
    }
  >();

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined
      ? Effect.succeed(override)
      : options.now !== undefined
        ? Effect.sync(options.now)
        : Clock.currentTimeMillis;

  const appendAuditIfPresent = Effect.fn("CredentialVaultManager.appendAuditIfPresent")(
    function* (input: {
      readonly actorId: SteeringAuthorId;
      readonly projectId: ProjectId;
      readonly entityId: string;
      readonly summary: string;
      readonly payloadText: string;
      readonly createdAtMs: number;
    }) {
      const auditLog = Option.orElse(
        yield* Effect.serviceOption(AuditLogPort),
        () => constructedAuditLog,
      );
      if (Option.isNone(auditLog)) return;
      yield* auditLog.value
        .append({
          actorId: input.actorId,
          projectId: input.projectId,
          category: "credential",
          entityId: input.entityId,
          summary: input.summary,
          payloadSha256: sha256Hex(input.payloadText),
          createdAtMs: input.createdAtMs,
        })
        .pipe(Effect.ignore);
    },
  );

  const loadVersionsForSecret = (projectId: ProjectId, secretName: string) =>
    sql<CredentialVersionRow>`
      SELECT credential_id, project_id, secret_name, version, status, fingerprint_sha256,
             backend_kind, backend_key, grace_until_ms, created_by, created_at_ms,
             rotated_at_ms, revoked_at_ms
      FROM factory_org_credential_versions
      WHERE project_id = ${projectId} AND secret_name = ${secretName}
      ORDER BY version ASC
    `.pipe(Effect.mapError(mapVaultStoreError("Load credential versions")));

  const terminateActiveSessionsForCredential: CredentialStatusPort["Service"]["terminateActiveSessionsForCredential"] =
    Effect.fn("CredentialVaultManager.terminateActiveSessionsForCredential")(function* (
      credentialId: OrgCredentialId,
    ) {
      const nowMs = yield* currentTimeMs();
      const dbTerminated = yield* sql<{ readonly session_id: string }>`
        UPDATE factory_org_active_cred_sessions
        SET terminated_at_ms = ${nowMs}
        WHERE credential_id = ${credentialId} AND terminated_at_ms IS NULL
        RETURNING session_id
      `.pipe(Effect.mapError(mapVaultStoreError("Terminate active credential sessions")));

      const terminatedIds = new Set<string>(dbTerminated.map((row) => row.session_id));

      for (const [sessionId, entry] of activeSessionCallbacks.entries()) {
        if (entry.credentialId === credentialId) {
          terminatedIds.add(sessionId);
          activeSessionCallbacks.delete(sessionId);
          if (entry.onTerminate !== undefined) {
            yield* entry.onTerminate().pipe(Effect.ignore);
          }
        }
      }

      return terminatedIds.size;
    });

  const resolveActiveSecret: CredentialStatusPort["Service"]["resolveActiveSecret"] = Effect.fn(
    "CredentialVaultManager.resolveActiveSecret",
  )(function* (projectId, secretName) {
    const trimmedName = secretName.trim();
    if (trimmedName.length === 0) {
      return yield* new CredentialStatusPortError({
        reason: "invalid_input",
        message: "secretName must be non-empty.",
      });
    }

    const key = cacheKeyFor(projectId, trimmedName);
    const cached = activeSecretCache.get(key);
    if (cached !== undefined) {
      // Verify the cached credential has not been revoked in SQLite (e.g., by another connection).
      const statusRows = yield* sql<{ readonly status: CredentialStatus }>`
        SELECT status FROM factory_org_credential_versions
        WHERE credential_id = ${cached.credentialId}
        LIMIT 1
      `.pipe(Effect.mapError(mapVaultStoreError("Check cached credential status")));
      if (statusRows[0]?.status === "active") {
        return {
          credentialId: cached.credentialId,
          projectId: cached.projectId,
          secretName: cached.secretName,
          version: cached.version,
          secretValue: cached.secretValue,
        } satisfies ResolvedActiveSecret;
      }
      activeSecretCache.delete(key);
    }

    const versions = yield* loadVersionsForSecret(projectId, trimmedName);
    const active = [...versions].toReversed().find((row) => row.status === "active");
    if (active === undefined) {
      const hasRevoked = versions.some((row) => row.status === "revoked");
      return yield* new CredentialStatusPortError({
        reason: hasRevoked ? "credential_revoked" : "not_found",
        message: hasRevoked
          ? `Credential "${trimmedName}" for project ${projectId} is revoked.`
          : `Credential "${trimmedName}" for project ${projectId} not found.`,
      });
    }

    const secretOpt = yield* backend.getSecret(active.backend_key);
    if (Option.isNone(secretOpt)) {
      return yield* new CredentialStatusPortError({
        reason: "not_found",
        credentialId: active.credential_id,
        message: `Secret material for credential ${active.credential_id} is missing from ${active.backend_kind} backend.`,
      });
    }

    const resolved: CachedHotSecret = {
      credentialId: OrgCredentialId.make(active.credential_id),
      projectId: ProjectId.make(active.project_id),
      secretName: active.secret_name,
      version: active.version,
      secretValue: secretOpt.value,
    };
    activeSecretCache.set(key, resolved);
    return resolved;
  });

  const listCredentials: CredentialStatusPort["Service"]["listCredentials"] = Effect.fn(
    "CredentialVaultManager.listCredentials",
  )(function* (projectId, listOptions) {
    const includeRevoked = listOptions?.includeRevoked ?? false;
    const rows = includeRevoked
      ? yield* sql<CredentialVersionRow>`
          SELECT credential_id, project_id, secret_name, version, status, fingerprint_sha256,
                 backend_kind, backend_key, grace_until_ms, created_by, created_at_ms,
                 rotated_at_ms, revoked_at_ms
          FROM factory_org_credential_versions
          WHERE project_id = ${projectId}
          ORDER BY secret_name ASC, version ASC
        `.pipe(Effect.mapError(mapVaultStoreError("List project credentials")))
      : yield* sql<CredentialVersionRow>`
          SELECT credential_id, project_id, secret_name, version, status, fingerprint_sha256,
                 backend_kind, backend_key, grace_until_ms, created_by, created_at_ms,
                 rotated_at_ms, revoked_at_ms
          FROM factory_org_credential_versions
          WHERE project_id = ${projectId} AND status != 'revoked'
          ORDER BY secret_name ASC, version ASC
        `.pipe(Effect.mapError(mapVaultStoreError("List active project credentials")));

    return rows.map(rowToView);
  });

  const rotate: CredentialStatusPort["Service"]["rotate"] = Effect.fn(
    "CredentialVaultManager.rotate",
  )(function* (input: RotateCredentialInput) {
    const secretName = input.secretName.trim();
    if (secretName.length === 0 || input.secretValue.length === 0) {
      return yield* new CredentialStatusPortError({
        reason: "invalid_input",
        message: "secretName and secretValue must be non-empty.",
      });
    }
    const gracePeriodMs = input.gracePeriodMs ?? 0;
    if (gracePeriodMs < 0) {
      return yield* new CredentialStatusPortError({
        reason: "invalid_input",
        message: "gracePeriodMs must be non-negative.",
      });
    }

    const nowMs = yield* currentTimeMs(input.nowMs);
    const fingerprintSha256 = sha256Hex(input.secretValue);
    const existing = yield* loadVersionsForSecret(input.projectId, secretName);
    const previousVersion = existing.at(-1)?.version ?? null;
    const nextVersion = (previousVersion ?? 0) + 1;
    const credentialId = OrgCredentialId.make(
      `cred:${input.projectId}:${secretName}:v${nextVersion}`,
    );
    const backendKey = `${input.projectId}:${secretName}:v${nextVersion}`;

    // Write secret material into pluggable backend BEFORE committing metadata swap in SQLite.
    yield* backend.putSecret(backendKey, input.secretValue);

    const priorNextStatus: CredentialStatus = gracePeriodMs > 0 ? "rotated_grace" : "revoked";
    const priorGraceUntilMs = gracePeriodMs > 0 ? nowMs + gracePeriodMs : null;
    const priorRevokedAtMs = gracePeriodMs > 0 ? null : nowMs;
    const rotatedAtMs = previousVersion === null ? null : nowMs;

    const insertedView = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            UPDATE factory_org_credential_versions
            SET status = ${priorNextStatus},
                rotated_at_ms = ${nowMs},
                grace_until_ms = ${priorGraceUntilMs},
                revoked_at_ms = COALESCE(revoked_at_ms, ${priorRevokedAtMs})
            WHERE project_id = ${input.projectId}
              AND secret_name = ${secretName}
              AND status = 'active'
          `;

          yield* sql`
            INSERT INTO factory_org_credential_versions (
              credential_id, project_id, secret_name, version, status, fingerprint_sha256,
              backend_kind, backend_key, grace_until_ms, created_by, created_at_ms,
              rotated_at_ms, revoked_at_ms
            ) VALUES (
              ${credentialId}, ${input.projectId}, ${secretName}, ${nextVersion}, 'active',
              ${fingerprintSha256}, ${backend.kind}, ${backendKey}, NULL, ${input.actorId},
              ${nowMs}, ${rotatedAtMs}, NULL
            )
          `;

          return {
            credentialId,
            projectId: input.projectId,
            secretName: TrimmedNonEmptyString.make(secretName),
            version: nextVersion,
            status: "active" as const,
            fingerprintSha256,
            rotatedAtMs,
            revokedAtMs: null,
          } satisfies CredentialRecordView;
        }),
      )
      .pipe(
        Effect.tapError(() => backend.deleteSecret(backendKey).pipe(Effect.ignore)),
        Effect.mapError(mapVaultStoreError("Commit credential rotation")),
      );

    // Atomic hot swap in memory so the very next call uses the rotated secret without restart.
    activeSecretCache.set(cacheKeyFor(input.projectId, secretName), {
      credentialId,
      projectId: input.projectId,
      secretName,
      version: nextVersion,
      secretValue: input.secretValue,
    });

    // If previous active version was revoked immediately (no grace period), wipe its secret from backend.
    if (gracePeriodMs === 0) {
      for (const prior of existing) {
        if (prior.status === "active") {
          yield* backend.deleteSecret(prior.backend_key).pipe(Effect.ignore);
        }
      }
    }

    yield* appendAuditIfPresent({
      actorId: input.actorId,
      projectId: input.projectId,
      entityId: credentialId,
      summary: `Rotated credential ${secretName} to v${nextVersion} (previous=${previousVersion ?? "none"})`,
      payloadText: `${credentialId}|${fingerprintSha256}|${nextVersion}`,
      createdAtMs: nowMs,
    });

    return {
      credential: insertedView,
      previousVersion,
    } satisfies RotateCredentialResult;
  });

  const revoke: CredentialStatusPort["Service"]["revoke"] = Effect.fn(
    "CredentialVaultManager.revoke",
  )(function* (input: RevokeCredentialInput) {
    const secretName = input.secretName.trim();
    const reason = input.reason.trim();
    if (secretName.length === 0 || reason.length === 0) {
      return yield* new CredentialStatusPortError({
        reason: "invalid_input",
        message: "secretName and reason must be non-empty.",
      });
    }

    const nowMs = yield* currentTimeMs(input.nowMs);

    const targetRow =
      input.credentialId !== undefined
        ? (yield* sql<CredentialVersionRow>`
            SELECT credential_id, project_id, secret_name, version, status, fingerprint_sha256,
                   backend_kind, backend_key, grace_until_ms, created_by, created_at_ms,
                   rotated_at_ms, revoked_at_ms
            FROM factory_org_credential_versions
            WHERE credential_id = ${input.credentialId}
            LIMIT 1
          `.pipe(Effect.mapError(mapVaultStoreError("Lookup credential by id"))))[0]
        : (() => {
            return undefined;
          })();

    const resolvedTarget =
      targetRow !== undefined
        ? targetRow
        : input.credentialId === undefined
          ? yield* loadVersionsForSecret(input.projectId, secretName).pipe(
              Effect.map(
                (rows) =>
                  [...rows].toReversed().find((row) => row.status !== "revoked") ?? rows.at(-1),
              ),
            )
          : undefined;

    if (resolvedTarget === undefined || resolvedTarget.project_id !== input.projectId) {
      return yield* new CredentialStatusPortError({
        reason: "not_found",
        message: `Credential "${secretName}" for project ${input.projectId} not found.`,
      });
    }

    const targetId = OrgCredentialId.make(resolvedTarget.credential_id);

    // 1. Mark revoked in SQLite immediately so OutboundDispatcher refuses any new claim.
    yield* sql`
      UPDATE factory_org_credential_versions
      SET status = 'revoked',
          revoked_at_ms = COALESCE(revoked_at_ms, ${nowMs}),
          grace_until_ms = NULL
      WHERE credential_id = ${targetId}
    `.pipe(Effect.mapError(mapVaultStoreError("Mark credential revoked")));

    // Evict from hot-swap cache and wipe secret material from backend.
    const cached = activeSecretCache.get(cacheKeyFor(input.projectId, resolvedTarget.secret_name));
    if (cached?.credentialId === targetId) {
      activeSecretCache.delete(cacheKeyFor(input.projectId, resolvedTarget.secret_name));
    }
    yield* backend.deleteSecret(resolvedTarget.backend_key).pipe(Effect.ignore);

    // 2. Terminate every active session registered under this credential.
    const terminatedSessionsCount = yield* terminateActiveSessionsForCredential(targetId);

    // 3. Trigger optional reconciliation hook for any in-flight `claimed`/`ambiguous` effects.
    const reconciliationTriggeredCount =
      options.onRevokeReconcile !== undefined
        ? yield* options
            .onRevokeReconcile({
              credentialId: targetId,
              projectId: input.projectId,
              secretName: resolvedTarget.secret_name,
              reason,
              actorId: input.actorId,
              revokedAtMs: nowMs,
            })
            .pipe(Effect.orElseSucceed(() => 0))
        : 0;

    // Record durable revocation audit row.
    yield* sql`
      INSERT INTO factory_org_credential_revocations (
        credential_id, project_id, secret_name, reason, revoked_by, revoked_at_ms,
        terminated_sessions_count, reconciliation_triggered_count
      ) VALUES (
        ${targetId}, ${input.projectId}, ${resolvedTarget.secret_name}, ${reason},
        ${input.actorId}, ${nowMs}, ${terminatedSessionsCount}, ${reconciliationTriggeredCount}
      )
    `.pipe(Effect.mapError(mapVaultStoreError("Insert credential revocation record")));

    yield* appendAuditIfPresent({
      actorId: input.actorId,
      projectId: input.projectId,
      entityId: targetId,
      summary: `Revoked credential ${resolvedTarget.secret_name} v${resolvedTarget.version}: ${reason}`,
      payloadText: `${targetId}|${reason}|${terminatedSessionsCount}|${reconciliationTriggeredCount}`,
      createdAtMs: nowMs,
    });

    const updatedView: CredentialRecordView = {
      credentialId: targetId,
      projectId: input.projectId,
      secretName: TrimmedNonEmptyString.make(resolvedTarget.secret_name),
      version: resolvedTarget.version,
      status: "revoked",
      fingerprintSha256: resolvedTarget.fingerprint_sha256,
      rotatedAtMs: resolvedTarget.rotated_at_ms,
      revokedAtMs: resolvedTarget.revoked_at_ms ?? nowMs,
    };

    return {
      credential: updatedView,
      terminatedSessionsCount,
      reconciliationTriggeredCount,
    } satisfies RevokeCredentialResult;
  });

  const assertNotRevokedForEffect: CredentialStatusPort["Service"]["assertNotRevokedForEffect"] =
    Effect.fn("CredentialVaultManager.assertNotRevokedForEffect")(function* (
      input: AssertCredentialForEffectInput,
    ) {
      const nowMs = yield* currentTimeMs();

      if (input.credentialId !== undefined && input.credentialId !== null) {
        const rows = yield* sql<CredentialVersionRow>`
          SELECT credential_id, project_id, secret_name, version, status, fingerprint_sha256,
                 backend_kind, backend_key, grace_until_ms, created_by, created_at_ms,
                 rotated_at_ms, revoked_at_ms
          FROM factory_org_credential_versions
          WHERE credential_id = ${input.credentialId}
          LIMIT 1
        `.pipe(Effect.mapError(mapVaultStoreError("Check credential by id for effect")));
        const row = rows[0];
        if (row === undefined) {
          return {
            allowed: false,
            credentialId: input.credentialId,
            reason: `Credential ${input.credentialId} not found.`,
          } satisfies CredentialEffectCheckResult;
        }
        const graceExpired =
          row.status === "rotated_grace" &&
          row.grace_until_ms !== null &&
          nowMs > row.grace_until_ms;
        if (row.status === "revoked" || graceExpired) {
          return {
            allowed: false,
            credentialId: OrgCredentialId.make(row.credential_id),
            reason: `Credential ${row.credential_id} (${row.secret_name}) is revoked.`,
          } satisfies CredentialEffectCheckResult;
        }
        return {
          allowed: true,
          credentialId: OrgCredentialId.make(row.credential_id),
          reason: null,
        } satisfies CredentialEffectCheckResult;
      }

      if (
        input.projectId !== undefined &&
        input.projectId !== null &&
        input.secretName !== undefined &&
        input.secretName !== null
      ) {
        const versions = yield* loadVersionsForSecret(input.projectId, input.secretName.trim());
        const active = versions.find((row) => row.status === "active");
        if (active !== undefined) {
          return {
            allowed: true,
            credentialId: OrgCredentialId.make(active.credential_id),
            reason: null,
          } satisfies CredentialEffectCheckResult;
        }
        const latest = versions.at(-1);
        if (latest !== undefined && latest.status === "revoked") {
          return {
            allowed: false,
            credentialId: OrgCredentialId.make(latest.credential_id),
            reason: `Credential "${input.secretName}" for project ${input.projectId} is revoked.`,
          } satisfies CredentialEffectCheckResult;
        }
      }

      if (input.projectId !== undefined && input.projectId !== null) {
        const rows = yield* sql<CredentialVersionRow>`
          SELECT credential_id, project_id, secret_name, version, status, fingerprint_sha256,
                 backend_kind, backend_key, grace_until_ms, created_by, created_at_ms,
                 rotated_at_ms, revoked_at_ms
          FROM factory_org_credential_versions
          WHERE project_id = ${input.projectId}
          ORDER BY secret_name ASC, version ASC
        `.pipe(Effect.mapError(mapVaultStoreError("Check project credentials for effect")));

        const bySecret = new Map<string, Array<CredentialVersionRow>>();
        for (const row of rows) {
          const list = bySecret.get(row.secret_name) ?? [];
          list.push(row);
          bySecret.set(row.secret_name, list);
        }
        for (const [name, list] of bySecret.entries()) {
          const hasActive = list.some((entry) => entry.status === "active");
          const latest = list.at(-1);
          if (!hasActive && latest !== undefined && latest.status === "revoked") {
            return {
              allowed: false,
              credentialId: OrgCredentialId.make(latest.credential_id),
              reason: `Credential "${name}" for project ${input.projectId} is revoked.`,
            } satisfies CredentialEffectCheckResult;
          }
        }
      }

      return {
        allowed: true,
        credentialId: null,
        reason: null,
      } satisfies CredentialEffectCheckResult;
    });

  const registerActiveSession: CredentialStatusPort["Service"]["registerActiveSession"] = Effect.fn(
    "CredentialVaultManager.registerActiveSession",
  )(function* (input: ActiveCredentialSessionRegistration) {
    const rows = yield* sql<{ readonly status: CredentialStatus; readonly project_id: string }>`
      SELECT status, project_id FROM factory_org_credential_versions
      WHERE credential_id = ${input.credentialId}
      LIMIT 1
    `.pipe(Effect.mapError(mapVaultStoreError("Verify credential before registering session")));
    const row = rows[0];
    if (row === undefined || row.project_id !== input.projectId) {
      return yield* new CredentialStatusPortError({
        reason: "not_found",
        credentialId: input.credentialId,
        message: `Credential ${input.credentialId} not found in project ${input.projectId}.`,
      });
    }
    if (row.status === "revoked") {
      return yield* new CredentialStatusPortError({
        reason: "credential_revoked",
        credentialId: input.credentialId,
        message: `Cannot register active session under revoked credential ${input.credentialId}.`,
      });
    }

    const nowMs = yield* currentTimeMs();
    yield* sql`
      INSERT INTO factory_org_active_cred_sessions (
        session_id, credential_id, project_id, secret_name, registered_at_ms, terminated_at_ms
      ) VALUES (
        ${input.sessionId}, ${input.credentialId}, ${input.projectId}, ${input.secretName},
        ${nowMs}, NULL
      )
      ON CONFLICT (session_id) DO UPDATE SET
        credential_id = excluded.credential_id,
        project_id = excluded.project_id,
        secret_name = excluded.secret_name,
        registered_at_ms = excluded.registered_at_ms,
        terminated_at_ms = NULL
    `.pipe(Effect.mapError(mapVaultStoreError("Persist active credential session")));

    activeSessionCallbacks.set(input.sessionId, {
      credentialId: input.credentialId,
      ...(input.onTerminate === undefined ? {} : { onTerminate: input.onTerminate }),
    });
  });

  const getRevocationHistory: CredentialVaultManager["Service"]["getRevocationHistory"] = Effect.fn(
    "CredentialVaultManager.getRevocationHistory",
  )(function* (projectId) {
    const rows = yield* sql<RevocationRow>`
      SELECT revocation_id, credential_id, project_id, secret_name, reason, revoked_by,
             revoked_at_ms, terminated_sessions_count, reconciliation_triggered_count
      FROM factory_org_credential_revocations
      WHERE project_id = ${projectId}
      ORDER BY revocation_id ASC
    `.pipe(Effect.mapError(mapVaultStoreError("Query credential revocation history")));

    return rows.map((row) => ({
      revocationId: row.revocation_id,
      credentialId: OrgCredentialId.make(row.credential_id),
      projectId: ProjectId.make(row.project_id),
      secretName: row.secret_name,
      reason: row.reason,
      revokedBy: SteeringAuthorId.make(row.revoked_by),
      revokedAtMs: row.revoked_at_ms,
      terminatedSessionsCount: row.terminated_sessions_count,
      reconciliationTriggeredCount: row.reconciliation_triggered_count,
    }));
  });

  return CredentialVaultManager.of({
    resolveActiveSecret,
    listCredentials,
    rotate,
    revoke,
    assertNotRevokedForEffect,
    registerActiveSession,
    terminateActiveSessionsForCredential,
    getRevocationHistory,
  });
});

export const layerWith = (
  options?: CredentialVaultManagerOptions,
): Layer.Layer<CredentialVaultManager | CredentialStatusPort, never, SqlClient.SqlClient> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const manager = yield* make(options);
      const port = CredentialStatusPort.of({
        resolveActiveSecret: manager.resolveActiveSecret,
        listCredentials: manager.listCredentials,
        rotate: manager.rotate,
        revoke: manager.revoke,
        assertNotRevokedForEffect: manager.assertNotRevokedForEffect,
        registerActiveSession: manager.registerActiveSession,
        terminateActiveSessionsForCredential: manager.terminateActiveSessionsForCredential,
      });
      return Context.make(CredentialVaultManager, manager).pipe(
        Context.add(CredentialStatusPort, port),
      );
    }),
  );

export const layer: Layer.Layer<
  CredentialVaultManager | CredentialStatusPort,
  never,
  SqlClient.SqlClient
> = layerWith();

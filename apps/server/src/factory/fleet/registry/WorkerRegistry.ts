// @effect-diagnostics-next-line nodeBuiltinImport:off -- HMAC-SHA256 signed worker tokens, SHA-256 credential digests, and timing-safe comparison.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Persists generated worker signing key to stateDir with mode 0600 across restarts.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Resolves signing key path under stateDir.
import * as NodePath from "node:path";

import {
  ProjectId,
  TrimmedNonEmptyString,
  WorkerCapability,
  WorkerCredentialId,
  WorkerId,
  type WorkerDescriptor,
  type WorkerIsolationMode,
  type WorkerOs,
  type WorkerStatus,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  WorkerRegistryError,
  WorkerRegistryPort,
  type IssuedWorkerCredential,
  type WorkerWorkspaceWipeRecord,
} from "../../c1/ports/WorkerRegistryPort.ts";

/**
 * Explicit honest revocation guarantee stored in `factory_fleet_revocations.audit_note`
 * and returned by `revoke`: bytes already downloaded prior to revocation cannot be
 * cryptographically recalled; coordinator queues a signed teardown/wipe directive.
 */
export const WORKER_REVOCATION_AUDIT_NOTE =
  "Worker revoked immediately: future check-ins, leases, credential minting, and artifact/checkpoint reads are denied. Bytes already downloaded to the host prior to revocation cannot be cryptographically recalled; workspace teardown/wipe directive has been recorded.";

const DEFAULT_SHORT_LIVED_TTL_MS = 300_000;
const DEFAULT_ENROLLMENT_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const TOKEN_VERSION_PREFIX = "fwt1";

const labelsJsonSchema = Schema.fromJsonString(Schema.Record(Schema.String, TrimmedNonEmptyString));
const allowedProjectsJsonSchema = Schema.fromJsonString(Schema.Array(ProjectId));
const capabilitiesJsonSchema = Schema.fromJsonString(Schema.Array(WorkerCapability));

const encodeLabelsJson = Schema.encodeSync(labelsJsonSchema);
const decodeLabelsJson = Schema.decodeSync(labelsJsonSchema);
const encodeAllowedProjectsJson = Schema.encodeSync(allowedProjectsJsonSchema);
const decodeAllowedProjectsJson = Schema.decodeSync(allowedProjectsJsonSchema);
const encodeCapabilitiesJson = Schema.encodeSync(capabilitiesJsonSchema);
const decodeCapabilitiesJson = Schema.decodeSync(capabilitiesJsonSchema);

const SignedTokenPayload = Schema.Struct({
  wid: WorkerId,
  cid: WorkerCredentialId,
  kind: Schema.Literals(["enrollment", "short_lived"]),
  kid: TrimmedNonEmptyString,
  pid: Schema.optional(ProjectId),
  iat: Schema.Number,
  exp: Schema.optional(Schema.Number),
  nonce: TrimmedNonEmptyString,
});
type SignedTokenPayload = typeof SignedTokenPayload.Type;

const decodeSignedTokenPayload = Schema.decodeUnknownSync(SignedTokenPayload);
const isWorkerRegistryError = Schema.is(WorkerRegistryError);

export interface WorkerRegistryOptions {
  /** Optional HMAC-SHA256 signing secret for enrollment & short-lived worker tokens. */
  readonly signingSecret?: string;
  /** Optional state directory where a generated signing secret is persisted (mode 0600) across restarts. */
  readonly stateDir?: string;
  /** Optional key identifier embedded in signed tokens. */
  readonly keyId?: string;
  /** Optional enrollment credential TTL in ms (defaults to 30 days). */
  readonly enrollmentTtlMs?: number;
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
}

export interface RotatedWorkerCredential {
  readonly worker: WorkerDescriptor;
  readonly enrollmentToken: string;
  readonly credentialId: WorkerCredentialId;
}

export interface ConfirmWorkspaceWipeInput {
  readonly workerId: WorkerId;
  readonly bearerToken: string;
  readonly verifiedClean: boolean;
  readonly note?: string | null;
  readonly wipedAtMs?: number;
}

/**
 * Extended worker lifecycle & wipe-confirmation admin service (R2-S2-10 & R2-S2-01).
 * Exposes `reactivateWorker`, `rotateWorkerCredential`, and `confirmWorkspaceWipe`
 * (allowing revoked workers to authenticate with their revoked enrollment token solely to confirm wipe).
 */
export class WorkerRegistryAdmin extends Context.Service<
  WorkerRegistryAdmin,
  {
    readonly reactivateWorker: (
      workerId: WorkerId,
    ) => Effect.Effect<WorkerDescriptor, WorkerRegistryError>;
    readonly rotateWorkerCredential: (
      workerId: WorkerId,
      options?: { readonly nowMs?: number; readonly ttlMs?: number },
    ) => Effect.Effect<RotatedWorkerCredential, WorkerRegistryError>;
    readonly confirmWorkspaceWipe: (
      input: ConfirmWorkspaceWipeInput,
    ) => Effect.Effect<WorkerWorkspaceWipeRecord, WorkerRegistryError>;
  }
>()("t3/factory/fleet/registry/WorkerRegistry/WorkerRegistryAdmin") {}

const adminHandleByPort = new WeakMap<
  WorkerRegistryPort["Service"],
  WorkerRegistryAdmin["Service"]
>();

/** Resolves the companion `WorkerRegistryAdmin` service attached to a `WorkerRegistryPort` implementation. */
export const getWorkerRegistryAdmin = (
  port: WorkerRegistryPort["Service"],
): WorkerRegistryAdmin["Service"] | null => adminHandleByPort.get(port) ?? null;

export const WORKER_SIGNING_KEY_FILENAME = "factory-worker-signing.key";

const loadOrPersistSigningSecret = (stateDir: string): string => {
  const keyPath = NodePath.join(stateDir, WORKER_SIGNING_KEY_FILENAME);
  try {
    const existing = NodeFS.readFileSync(keyPath, "utf8").trim();
    if (existing.length > 0) return existing;
  } catch {
    // Key does not exist yet; create atomically with mode 0600 below.
  }
  NodeFS.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const generated = NodeCrypto.randomBytes(32).toString("hex");
  try {
    NodeFS.writeFileSync(keyPath, `${generated}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    NodeFS.chmodSync(keyPath, 0o600);
    return generated;
  } catch {
    const raced = NodeFS.readFileSync(keyPath, "utf8").trim();
    if (raced.length > 0) return raced;
    NodeFS.writeFileSync(keyPath, `${generated}\n`, { encoding: "utf8", mode: 0o600 });
    NodeFS.chmodSync(keyPath, 0o600);
    return generated;
  }
};

interface WorkerRow {
  readonly worker_id: string;
  readonly host_name: string;
  readonly os: WorkerOs;
  readonly labels_json: string;
  readonly allowed_project_ids_json: string | null;
  readonly capabilities_json: string;
  readonly interactive_slots_total: number;
  readonly headless_slots_total: number;
  readonly status: WorkerStatus;
  readonly isolation_mode: WorkerIsolationMode;
  readonly enrolled_at_ms: number;
  readonly last_check_in_at_ms: number | null;
  readonly clock_offset_ms: number | null;
  readonly clock_uncertainty_ms: number | null;
}

interface CredentialRow {
  readonly credential_id: string;
  readonly worker_id: string;
  readonly kind: "enrollment" | "short_lived";
  readonly project_id: string | null;
  readonly token_sha256: string;
  readonly issued_at_ms: number;
  readonly expires_at_ms: number | null;
  readonly revoked_at_ms: number | null;
}

interface RevocationRow {
  readonly worker_id: string;
  readonly wipe_confirmed_at_ms: number | null;
  readonly wipe_verified_clean: number | null;
}

const sha256Hex = (value: string): string =>
  NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");

const timingSafeEqualString = (left: string, right: string): boolean => {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  if (leftBuf.byteLength !== rightBuf.byteLength) return false;
  return NodeCrypto.timingSafeEqual(leftBuf, rightBuf);
};

const hmacBase64Url = (secret: string, signingInput: string): string =>
  NodeCrypto.createHmac("sha256", secret).update(signingInput, "utf8").digest("base64url");

export const signWorkerToken = (payload: SignedTokenPayload, signingSecret: string): string => {
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signingInput = `${TOKEN_VERSION_PREFIX}.${encodedPayload}`;
  const signature = hmacBase64Url(signingSecret, signingInput);
  return `${signingInput}.${signature}`;
};

export const parseSignedWorkerToken = (
  token: string,
): {
  readonly payload: SignedTokenPayload;
  readonly signingInput: string;
  readonly signature: string;
} | null => {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_VERSION_PREFIX) return null;
  const encodedPayload = parts[1];
  const signature = parts[2];
  if (
    encodedPayload === undefined ||
    signature === undefined ||
    encodedPayload.length === 0 ||
    signature.length === 0
  ) {
    return null;
  }
  try {
    const rawJson = Buffer.from(encodedPayload, "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(rawJson);
    const payload = decodeSignedTokenPayload(parsed);
    return {
      payload,
      signingInput: `${TOKEN_VERSION_PREFIX}.${encodedPayload}`,
      signature,
    };
  } catch {
    return null;
  }
};

export const verifySignedWorkerTokenSignature = (
  token: string,
  signingSecret: string,
): SignedTokenPayload | null => {
  const parsed = parseSignedWorkerToken(token);
  if (parsed === null) return null;
  const expectedSig = hmacBase64Url(signingSecret, parsed.signingInput);
  if (!timingSafeEqualString(parsed.signature, expectedSig)) return null;
  return parsed.payload;
};

const descriptorOfRow = (row: WorkerRow): WorkerDescriptor => ({
  workerId: WorkerId.make(row.worker_id),
  hostName: TrimmedNonEmptyString.make(row.host_name),
  os: row.os,
  labels: decodeLabelsJson(row.labels_json),
  allowedProjectIds:
    row.allowed_project_ids_json === null
      ? null
      : decodeAllowedProjectsJson(row.allowed_project_ids_json),
  capabilities: decodeCapabilitiesJson(row.capabilities_json),
  interactiveSlotsTotal: row.interactive_slots_total,
  headlessSlotsTotal: row.headless_slots_total,
  status: row.status,
  isolationMode: row.isolation_mode,
  enrolledAtMs: row.enrolled_at_ms,
  lastCheckInAtMs: row.last_check_in_at_ms,
  clockOffsetMs: row.clock_offset_ms,
  clockUncertaintyMs: row.clock_uncertainty_ms,
});

const sanitizeLabels = (
  labels: Readonly<Record<string, string>> | undefined,
  workerId: string,
): Effect.Effect<Record<string, string>, WorkerRegistryError> =>
  Effect.try({
    try: () => {
      const sanitized: Record<string, string> = {};
      if (labels === undefined) return sanitized;
      for (const [key, value] of Object.entries(labels)) {
        const trimmedKey = key.trim();
        const trimmedValue = value.trim();
        if (trimmedKey.length === 0 || trimmedValue.length === 0) {
          throw new WorkerRegistryError({
            reason: "invalid_input",
            workerId,
            message: `Worker label key and value must be non-empty (got "${key}"="${value}").`,
          });
        }
        sanitized[trimmedKey] = TrimmedNonEmptyString.make(trimmedValue);
      }
      return sanitized;
    },
    catch: (cause) =>
      isWorkerRegistryError(cause)
        ? cause
        : new WorkerRegistryError({
            reason: "invalid_input",
            workerId,
            message: `Invalid worker labels: ${String(cause)}`,
          }),
  });

const mapStoreError =
  (operation: string, workerId?: string) =>
  (cause: unknown): WorkerRegistryError =>
    isWorkerRegistryError(cause)
      ? cause
      : new WorkerRegistryError({
          reason: "store",
          ...(workerId === undefined ? {} : { workerId }),
          message: `${operation} failed: ${String(cause)}`,
        });

const make = Effect.fn("WorkerRegistry.make")(function* (options: WorkerRegistryOptions = {}) {
  const sql = yield* SqlClient.SqlClient;
  const envSecretOpt = yield* Config.String("FACTORY_WORKER_SIGNING_SECRET").pipe(
    Config.option,
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  const configuredSecret =
    options.signingSecret ?? (Option.isSome(envSecretOpt) ? envSecretOpt.value.trim() : undefined);
  const signingSecret =
    configuredSecret !== undefined && configuredSecret.length > 0
      ? configuredSecret
      : options.stateDir !== undefined && options.stateDir.trim().length > 0
        ? loadOrPersistSigningSecret(options.stateDir.trim())
        : NodeCrypto.randomBytes(32).toString("hex");
  const keyId = TrimmedNonEmptyString.make(
    options.keyId ?? `wk:${sha256Hex(signingSecret).slice(0, 12)}`,
  );
  const enrollmentTtlMs =
    options.enrollmentTtlMs !== undefined &&
    Number.isFinite(options.enrollmentTtlMs) &&
    options.enrollmentTtlMs > 0
      ? Math.trunc(options.enrollmentTtlMs)
      : DEFAULT_ENROLLMENT_TTL_MS;

  const serverTimeMs = (): Effect.Effect<number> =>
    options.now !== undefined ? Effect.sync(options.now) : Clock.currentTimeMillis;

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined ? Effect.succeed(override) : serverTimeMs();

  const selectWorkerRow = (workerId: WorkerId) =>
    sql<WorkerRow>`
        SELECT
          worker_id, host_name, os, labels_json, allowed_project_ids_json, capabilities_json,
          interactive_slots_total, headless_slots_total, status, isolation_mode,
          enrolled_at_ms, last_check_in_at_ms, clock_offset_ms, clock_uncertainty_ms
        FROM factory_fleet_workers
        WHERE worker_id = ${workerId}
      `.pipe(Effect.map((rows) => rows[0]));

  const verifyCredentialInDb = Effect.fn("WorkerRegistry.verifyCredentialInDb")(function* (
    workerId: WorkerId,
    bearerToken: string,
    atMs: number,
    scope?: {
      readonly requiredKind?: "enrollment" | "short_lived";
      readonly projectId?: ProjectId;
      readonly allowRevoked?: boolean;
    },
  ) {
    const trimmedToken = bearerToken.trim();
    const row = yield* selectWorkerRow(workerId).pipe(
      Effect.mapError(mapStoreError("Lookup worker", workerId)),
    );
    if (row === undefined) {
      return yield* new WorkerRegistryError({
        reason: "not_found",
        workerId,
        message: `Worker ${workerId} not found.`,
      });
    }
    if (row.status === "revoked" && scope?.allowRevoked !== true) {
      return yield* new WorkerRegistryError({
        reason: "worker_revoked",
        workerId,
        message: `Worker ${workerId} has been revoked.`,
      });
    }
    if (trimmedToken.length === 0) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId,
        message: `Missing bearer token for worker ${workerId}.`,
      });
    }
    const parsed = parseSignedWorkerToken(trimmedToken);
    if (parsed === null || parsed.payload.wid !== workerId) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId,
        message: `Malformed or mismatched bearer token for worker ${workerId}.`,
      });
    }
    // Always verify signing key ID and HMAC-SHA256 signature (no unsigned fallback).
    if (parsed.payload.kid !== keyId) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId,
        message: `Unknown signing key ID "${parsed.payload.kid}" for worker ${workerId}.`,
      });
    }
    const expectedSig = hmacBase64Url(signingSecret, parsed.signingInput);
    if (!timingSafeEqualString(parsed.signature, expectedSig)) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId,
        message: `Invalid bearer token signature for worker ${workerId}.`,
      });
    }
    if (parsed.payload.exp !== undefined && parsed.payload.exp <= atMs) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId,
        message: `Bearer token for worker ${workerId} has expired.`,
      });
    }
    const tokenHash = sha256Hex(trimmedToken);
    const creds = yield* sql<CredentialRow>`
          SELECT
            credential_id, worker_id, kind, project_id, token_sha256,
            issued_at_ms, expires_at_ms, revoked_at_ms
          FROM factory_fleet_worker_credentials
          WHERE worker_id = ${workerId}
            AND credential_id = ${parsed.payload.cid}
        `.pipe(Effect.mapError(mapStoreError("Lookup worker credential", workerId)));
    const cred = creds[0];
    const credRevokedAllowed = scope?.allowRevoked === true && row.status === "revoked";
    if (
      cred === undefined ||
      (cred.revoked_at_ms !== null && !credRevokedAllowed) ||
      !timingSafeEqualString(cred.token_sha256, tokenHash)
    ) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId,
        message: `Invalid or revoked bearer token for worker ${workerId}.`,
      });
    }
    if (cred.kind !== parsed.payload.kind) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId,
        message: `Credential kind mismatch for worker ${workerId}.`,
      });
    }
    if ((cred.project_id ?? undefined) !== parsed.payload.pid) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId,
        message: `Credential project scope mismatch for worker ${workerId}.`,
      });
    }
    if (cred.expires_at_ms !== null && cred.expires_at_ms <= atMs) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId,
        message: `Credential ${cred.credential_id} for worker ${workerId} has expired.`,
      });
    }
    if (scope?.requiredKind !== undefined && cred.kind !== scope.requiredKind) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId,
        message: `Credential ${cred.credential_id} of kind "${cred.kind}" cannot be used where "${scope.requiredKind}" is required.`,
      });
    }
    if (cred.kind === "short_lived") {
      if (cred.project_id === null) {
        return yield* new WorkerRegistryError({
          reason: "invalid_token",
          workerId,
          message: `Short-lived credential ${cred.credential_id} is missing project scope.`,
        });
      }
      if (scope?.projectId !== undefined && cred.project_id !== scope.projectId) {
        return yield* new WorkerRegistryError({
          reason: "invalid_token",
          workerId,
          message: `Short-lived credential ${cred.credential_id} is scoped to project ${cred.project_id}, not ${scope.projectId}.`,
        });
      }
    }
    const descriptor = descriptorOfRow(row);
    if (cred.kind === "short_lived" && cred.project_id !== null) {
      const scopedProjectId = ProjectId.make(cred.project_id);
      if (
        descriptor.allowedProjectIds !== null &&
        !descriptor.allowedProjectIds.includes(scopedProjectId)
      ) {
        return yield* new WorkerRegistryError({
          reason: "invalid_token",
          workerId,
          message: `Worker ${workerId} is no longer permitted to access project ${scopedProjectId}.`,
        });
      }
      return {
        ...descriptor,
        allowedProjectIds: [scopedProjectId],
      };
    }
    return descriptor;
  });

  const enroll: WorkerRegistryPort["Service"]["enroll"] = Effect.fn("WorkerRegistry.enroll")(
    function* (input) {
      const hostName = input.hostName.trim();
      if (
        hostName.length === 0 ||
        !Number.isInteger(input.interactiveSlotsTotal) ||
        input.interactiveSlotsTotal < 0 ||
        !Number.isInteger(input.headlessSlotsTotal) ||
        input.headlessSlotsTotal < 0
      ) {
        return yield* new WorkerRegistryError({
          reason: "invalid_input",
          ...(input.workerId === undefined ? {} : { workerId: input.workerId }),
          message:
            "Worker hostName must be non-empty and slot totals must be non-negative integers.",
        });
      }
      const workerId = input.workerId ?? WorkerId.make(`worker:${NodeCrypto.randomUUID()}`);
      const labels = yield* sanitizeLabels(input.labels, workerId);
      const enrolledAtMs = yield* currentTimeMs(input.enrolledAtMs);
      const isolationMode: WorkerIsolationMode =
        input.isolationMode ?? "os_user_and_exclusive_slot";
      const allowedProjectIds =
        input.allowedProjectIds === undefined ? null : input.allowedProjectIds;
      const capabilities = [...input.capabilities];

      const credentialId = WorkerCredentialId.make(`wcred:${NodeCrypto.randomUUID()}`);
      const enrollmentExpiresAtMs = enrolledAtMs + enrollmentTtlMs;
      const enrollmentToken = signWorkerToken(
        {
          wid: workerId,
          cid: credentialId,
          kind: "enrollment",
          kid: keyId,
          iat: enrolledAtMs,
          exp: enrollmentExpiresAtMs,
          nonce: TrimmedNonEmptyString.make(NodeCrypto.randomBytes(16).toString("hex")),
        },
        signingSecret,
      );
      const tokenHash = sha256Hex(enrollmentToken);

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = yield* selectWorkerRow(workerId);
            if (existing !== undefined) {
              return yield* new WorkerRegistryError({
                reason: "already_exists",
                workerId,
                message: `Worker ${workerId} is already enrolled.`,
              });
            }

            const labelsJson = encodeLabelsJson(labels);
            const allowedProjectsJson =
              allowedProjectIds === null ? null : encodeAllowedProjectsJson(allowedProjectIds);
            const capabilitiesJson = encodeCapabilitiesJson(capabilities);

            yield* sql`
                INSERT INTO factory_fleet_workers (
                  worker_id, host_name, os, labels_json, allowed_project_ids_json,
                  capabilities_json, interactive_slots_total, headless_slots_total,
                  status, isolation_mode, enrolled_at_ms
                ) VALUES (
                  ${workerId}, ${hostName}, ${input.os}, ${labelsJson}, ${allowedProjectsJson},
                  ${capabilitiesJson}, ${input.interactiveSlotsTotal}, ${input.headlessSlotsTotal},
                  ${"active"}, ${isolationMode}, ${enrolledAtMs}
                )
              `;

            yield* sql`
                INSERT INTO factory_fleet_worker_credentials (
                  credential_id, worker_id, kind, project_id, token_sha256,
                  issued_at_ms, expires_at_ms, revoked_at_ms
                ) VALUES (
                  ${credentialId}, ${workerId}, ${"enrollment"}, ${null}, ${tokenHash},
                  ${enrolledAtMs}, ${enrollmentExpiresAtMs}, ${null}
                )
              `;

            const worker: WorkerDescriptor = {
              workerId,
              hostName: TrimmedNonEmptyString.make(hostName),
              os: input.os,
              labels,
              allowedProjectIds: allowedProjectIds === null ? null : [...allowedProjectIds],
              capabilities,
              interactiveSlotsTotal: input.interactiveSlotsTotal,
              headlessSlotsTotal: input.headlessSlotsTotal,
              status: "active",
              isolationMode,
              enrolledAtMs,
              lastCheckInAtMs: null,
              clockOffsetMs: null,
              clockUncertaintyMs: null,
            };
            return { worker, enrollmentToken, credentialId };
          }),
        )
        .pipe(Effect.mapError(mapStoreError("Enroll worker", workerId)));
    },
  );

  const checkIn: WorkerRegistryPort["Service"]["checkIn"] = Effect.fn("WorkerRegistry.checkIn")(
    function* (input) {
      // Always use server clock for check-in timestamps and serverTimeMs (never trust worker clock).
      const checkedInAtMs = yield* serverTimeMs();
      const authenticated = yield* verifyCredentialInDb(
        input.workerId,
        input.bearerToken,
        checkedInAtMs,
        { requiredKind: "enrollment" },
      );

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            // Operator-set capabilities are authoritative; worker check-ins cannot overwrite them.
            const nextClockOffset =
              input.clockOffsetMs !== undefined ? input.clockOffsetMs : authenticated.clockOffsetMs;
            const nextClockUncertainty =
              input.clockUncertaintyMs !== undefined
                ? input.clockUncertaintyMs
                : authenticated.clockUncertaintyMs;

            yield* sql`
                UPDATE factory_fleet_workers
                SET
                  last_check_in_at_ms = ${checkedInAtMs},
                  clock_offset_ms = ${nextClockOffset},
                  clock_uncertainty_ms = ${nextClockUncertainty},
                  health_note = ${input.healthNote ?? null}
                WHERE worker_id = ${input.workerId}
              `;

            const revocations = yield* sql<RevocationRow>`
                SELECT worker_id, wipe_confirmed_at_ms, wipe_verified_clean
                FROM factory_fleet_revocations
                WHERE worker_id = ${input.workerId}
              `;
            const revocation = revocations[0];
            const wipePending =
              revocation !== undefined &&
              (revocation.wipe_confirmed_at_ms === null || revocation.wipe_verified_clean !== 1);

            const updatedRow = yield* selectWorkerRow(input.workerId);
            const worker: WorkerDescriptor =
              updatedRow !== undefined
                ? descriptorOfRow(updatedRow)
                : {
                    ...authenticated,
                    lastCheckInAtMs: checkedInAtMs,
                    clockOffsetMs: nextClockOffset,
                    clockUncertaintyMs: nextClockUncertainty,
                  };

            return {
              worker,
              wipePending,
              serverTimeMs: checkedInAtMs,
            };
          }),
        )
        .pipe(Effect.mapError(mapStoreError("Worker check-in", input.workerId)));
    },
  );

  const updateLabels: WorkerRegistryPort["Service"]["updateLabels"] = Effect.fn(
    "WorkerRegistry.updateLabels",
  )(function* (input) {
    const sanitizedLabels = yield* sanitizeLabels(input.labels, input.workerId);
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existing = yield* selectWorkerRow(input.workerId);
          if (existing === undefined) {
            return yield* new WorkerRegistryError({
              reason: "not_found",
              workerId: input.workerId,
              message: `Worker ${input.workerId} not found.`,
            });
          }
          if (existing.status === "revoked") {
            return yield* new WorkerRegistryError({
              reason: "worker_revoked",
              workerId: input.workerId,
              message: `Cannot update labels on revoked worker ${input.workerId}.`,
            });
          }
          const nextAllowedJson =
            input.allowedProjectIds === undefined
              ? existing.allowed_project_ids_json
              : input.allowedProjectIds === null
                ? null
                : encodeAllowedProjectsJson(input.allowedProjectIds);
          const nextCapabilitiesJson =
            input.capabilities === undefined
              ? existing.capabilities_json
              : encodeCapabilitiesJson(input.capabilities);

          yield* sql`
              UPDATE factory_fleet_workers
              SET
                labels_json = ${encodeLabelsJson(sanitizedLabels)},
                allowed_project_ids_json = ${nextAllowedJson},
                capabilities_json = ${nextCapabilitiesJson}
              WHERE worker_id = ${input.workerId}
            `;

          const updated = yield* selectWorkerRow(input.workerId);
          return descriptorOfRow(updated ?? existing);
        }),
      )
      .pipe(Effect.mapError(mapStoreError("Update worker labels", input.workerId)));
  });

  const drain: WorkerRegistryPort["Service"]["drain"] = Effect.fn("WorkerRegistry.drain")(
    function* (workerId, reason) {
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = yield* selectWorkerRow(workerId);
            if (existing === undefined) {
              return yield* new WorkerRegistryError({
                reason: "not_found",
                workerId,
                message: `Worker ${workerId} not found.`,
              });
            }
            if (existing.status === "revoked") {
              return yield* new WorkerRegistryError({
                reason: "worker_revoked",
                workerId,
                message: `Revoked worker ${workerId} cannot be drained.`,
              });
            }
            yield* sql`
                UPDATE factory_fleet_workers
                SET status = ${"draining"}, drain_reason = ${reason ?? null}
                WHERE worker_id = ${workerId}
              `;
            const updated = yield* selectWorkerRow(workerId);
            return descriptorOfRow(updated ?? { ...existing, status: "draining" });
          }),
        )
        .pipe(Effect.mapError(mapStoreError("Drain worker", workerId)));
    },
  );

  const revoke: WorkerRegistryPort["Service"]["revoke"] = Effect.fn("WorkerRegistry.revoke")(
    function* (workerId, reason) {
      const trimmedReason = reason.trim();
      if (trimmedReason.length === 0) {
        return yield* new WorkerRegistryError({
          reason: "invalid_input",
          workerId,
          message: "Revocation reason must be non-empty.",
        });
      }
      const atMs = yield* currentTimeMs();

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = yield* selectWorkerRow(workerId);
            if (existing === undefined) {
              return yield* new WorkerRegistryError({
                reason: "not_found",
                workerId,
                message: `Worker ${workerId} not found.`,
              });
            }

            yield* sql`
                UPDATE factory_fleet_workers
                SET status = ${"revoked"}
                WHERE worker_id = ${workerId}
              `;

            yield* sql`
                UPDATE factory_fleet_worker_credentials
                SET revoked_at_ms = COALESCE(revoked_at_ms, ${atMs})
                WHERE worker_id = ${workerId}
              `;

            yield* sql`
                INSERT INTO factory_fleet_revocations (
                  worker_id, reason, audit_note, revoked_at_ms, wipe_requested_at_ms
                ) VALUES (
                  ${workerId}, ${trimmedReason}, ${WORKER_REVOCATION_AUDIT_NOTE}, ${atMs}, ${atMs}
                )
                ON CONFLICT(worker_id) DO UPDATE SET
                  reason = excluded.reason,
                  audit_note = excluded.audit_note,
                  wipe_requested_at_ms = excluded.wipe_requested_at_ms
              `;

            const updated = yield* selectWorkerRow(workerId);
            return {
              worker: descriptorOfRow(updated ?? { ...existing, status: "revoked" }),
              wipeRequested: true,
              auditNote: WORKER_REVOCATION_AUDIT_NOTE,
            };
          }),
        )
        .pipe(Effect.mapError(mapStoreError("Revoke worker", workerId)));
    },
  );

  const recordWorkspaceWipe: WorkerRegistryPort["Service"]["recordWorkspaceWipe"] = Effect.fn(
    "WorkerRegistry.recordWorkspaceWipe",
  )(function* (input) {
    const wipedAtMs = yield* currentTimeMs(input.wipedAtMs);
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existing = yield* selectWorkerRow(input.workerId);
          if (existing === undefined) {
            return yield* new WorkerRegistryError({
              reason: "not_found",
              workerId: input.workerId,
              message: `Worker ${input.workerId} not found.`,
            });
          }

          const updatedRows = yield* sql<{ readonly worker_id: string }>`
              UPDATE factory_fleet_revocations
              SET
                wipe_confirmed_at_ms = ${wipedAtMs},
                wipe_verified_clean = ${input.verifiedClean ? 1 : 0},
                wipe_note = ${input.note ?? null}
              WHERE worker_id = ${input.workerId}
              RETURNING worker_id
            `;
          if (updatedRows.length === 0) {
            return yield* new WorkerRegistryError({
              reason: "not_found",
              workerId: input.workerId,
              message: `No revocation record found for worker ${input.workerId}.`,
            });
          }

          const record: WorkerWorkspaceWipeRecord = {
            workerId: input.workerId,
            wipedAtMs,
            verifiedClean: input.verifiedClean,
            note: input.note ?? null,
          };
          return record;
        }),
      )
      .pipe(Effect.mapError(mapStoreError("Record workspace wipe", input.workerId)));
  });

  const getWorker: WorkerRegistryPort["Service"]["getWorker"] = Effect.fn(
    "WorkerRegistry.getWorker",
  )(function* (workerId) {
    const row = yield* selectWorkerRow(workerId).pipe(
      Effect.mapError(mapStoreError("Get worker", workerId)),
    );
    return row === undefined ? Option.none() : Option.some(descriptorOfRow(row));
  });

  const listWorkers: WorkerRegistryPort["Service"]["listWorkers"] = Effect.fn(
    "WorkerRegistry.listWorkers",
  )(function* (filter) {
    const rows = yield* sql<WorkerRow>`
        SELECT
          worker_id, host_name, os, labels_json, allowed_project_ids_json, capabilities_json,
          interactive_slots_total, headless_slots_total, status, isolation_mode,
          enrolled_at_ms, last_check_in_at_ms, clock_offset_ms, clock_uncertainty_ms
        FROM factory_fleet_workers
        ORDER BY enrolled_at_ms ASC, worker_id ASC
      `.pipe(Effect.mapError(mapStoreError("List workers")));

    return rows.map(descriptorOfRow).filter((worker) => {
      if (filter?.status !== undefined && worker.status !== filter.status) return false;
      if (filter?.os !== undefined && worker.os !== filter.os) return false;
      if (
        filter?.projectId !== undefined &&
        worker.allowedProjectIds !== null &&
        !worker.allowedProjectIds.includes(filter.projectId)
      ) {
        return false;
      }
      return true;
    });
  });

  const issueShortLivedCredential: WorkerRegistryPort["Service"]["issueShortLivedCredential"] =
    Effect.fn("WorkerRegistry.issueShortLivedCredential")(function* (input) {
      const ttlMs = input.ttlMs ?? DEFAULT_SHORT_LIVED_TTL_MS;
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        return yield* new WorkerRegistryError({
          reason: "invalid_input",
          workerId: input.workerId,
          message: `Short-lived credential ttlMs must be positive (got ${ttlMs}).`,
        });
      }
      const issuedAtMs = yield* currentTimeMs(input.nowMs);
      const expiresAtMs = issuedAtMs + Math.trunc(ttlMs);

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const row = yield* selectWorkerRow(input.workerId);
            if (row === undefined) {
              return yield* new WorkerRegistryError({
                reason: "not_found",
                workerId: input.workerId,
                message: `Worker ${input.workerId} not found.`,
              });
            }
            if (row.status === "revoked") {
              return yield* new WorkerRegistryError({
                reason: "worker_revoked",
                workerId: input.workerId,
                message: `Refusing to mint short-lived credential for revoked worker ${input.workerId}.`,
              });
            }
            const worker = descriptorOfRow(row);
            if (
              worker.allowedProjectIds !== null &&
              !worker.allowedProjectIds.includes(input.projectId)
            ) {
              return yield* new WorkerRegistryError({
                reason: "invalid_input",
                workerId: input.workerId,
                message: `Worker ${input.workerId} is not allowed to access project ${input.projectId}.`,
              });
            }

            const credentialId = WorkerCredentialId.make(`projcred:${NodeCrypto.randomUUID()}`);
            const token = signWorkerToken(
              {
                wid: input.workerId,
                cid: credentialId,
                kind: "short_lived",
                kid: keyId,
                pid: input.projectId,
                iat: issuedAtMs,
                exp: expiresAtMs,
                nonce: TrimmedNonEmptyString.make(NodeCrypto.randomBytes(16).toString("hex")),
              },
              signingSecret,
            );
            const tokenHash = sha256Hex(token);

            yield* sql`
                INSERT INTO factory_fleet_worker_credentials (
                  credential_id, worker_id, kind, project_id, token_sha256,
                  issued_at_ms, expires_at_ms, revoked_at_ms
                ) VALUES (
                  ${credentialId}, ${input.workerId}, ${"short_lived"}, ${input.projectId},
                  ${tokenHash}, ${issuedAtMs}, ${expiresAtMs}, ${null}
                )
              `;

            const issued: IssuedWorkerCredential = {
              credentialId,
              workerId: input.workerId,
              projectId: input.projectId,
              token,
              issuedAtMs,
              expiresAtMs,
            };
            return issued;
          }),
        )
        .pipe(Effect.mapError(mapStoreError("Issue short-lived credential", input.workerId)));
    });

  const authenticateWorkerToken: WorkerRegistryPort["Service"]["authenticateWorkerToken"] =
    Effect.fn("WorkerRegistry.authenticateWorkerToken")(function* (workerId, bearerToken, scope) {
      const atMs = yield* serverTimeMs();
      return yield* verifyCredentialInDb(workerId, bearerToken, atMs, scope);
    });

  const reactivateWorker: WorkerRegistryAdmin["Service"]["reactivateWorker"] = Effect.fn(
    "WorkerRegistry.reactivateWorker",
  )(function* (workerId) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existing = yield* selectWorkerRow(workerId);
          if (existing === undefined) {
            return yield* new WorkerRegistryError({
              reason: "not_found",
              workerId,
              message: `Worker ${workerId} not found.`,
            });
          }
          if (existing.status === "revoked") {
            return yield* new WorkerRegistryError({
              reason: "worker_revoked",
              workerId,
              message: `Revoked worker ${workerId} cannot be reactivated.`,
            });
          }
          yield* sql`
              UPDATE factory_fleet_workers
              SET status = ${"active"}, drain_reason = ${null}
              WHERE worker_id = ${workerId}
            `;
          const updated = yield* selectWorkerRow(workerId);
          return descriptorOfRow(updated ?? { ...existing, status: "active" });
        }),
      )
      .pipe(Effect.mapError(mapStoreError("Reactivate worker", workerId)));
  });

  const rotateWorkerCredential: WorkerRegistryAdmin["Service"]["rotateWorkerCredential"] =
    Effect.fn("WorkerRegistry.rotateWorkerCredential")(function* (workerId, rotateOptions) {
      const ttlMs = rotateOptions?.ttlMs ?? enrollmentTtlMs;
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        return yield* new WorkerRegistryError({
          reason: "invalid_input",
          workerId,
          message: `Enrollment credential ttlMs must be positive (got ${ttlMs}).`,
        });
      }
      const issuedAtMs = yield* currentTimeMs(rotateOptions?.nowMs);
      const expiresAtMs = issuedAtMs + Math.trunc(ttlMs);

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = yield* selectWorkerRow(workerId);
            if (existing === undefined) {
              return yield* new WorkerRegistryError({
                reason: "not_found",
                workerId,
                message: `Worker ${workerId} not found.`,
              });
            }
            if (existing.status === "revoked") {
              return yield* new WorkerRegistryError({
                reason: "worker_revoked",
                workerId,
                message: `Cannot rotate credentials for revoked worker ${workerId}.`,
              });
            }

            yield* sql`
                UPDATE factory_fleet_worker_credentials
                SET revoked_at_ms = COALESCE(revoked_at_ms, ${issuedAtMs})
                WHERE worker_id = ${workerId}
                  AND kind = ${"enrollment"}
                  AND revoked_at_ms IS NULL
              `;

            const credentialId = WorkerCredentialId.make(`wcred:${NodeCrypto.randomUUID()}`);
            const enrollmentToken = signWorkerToken(
              {
                wid: workerId,
                cid: credentialId,
                kind: "enrollment",
                kid: keyId,
                iat: issuedAtMs,
                exp: expiresAtMs,
                nonce: TrimmedNonEmptyString.make(NodeCrypto.randomBytes(16).toString("hex")),
              },
              signingSecret,
            );
            const tokenHash = sha256Hex(enrollmentToken);

            yield* sql`
                INSERT INTO factory_fleet_worker_credentials (
                  credential_id, worker_id, kind, project_id, token_sha256,
                  issued_at_ms, expires_at_ms, revoked_at_ms
                ) VALUES (
                  ${credentialId}, ${workerId}, ${"enrollment"}, ${null}, ${tokenHash},
                  ${issuedAtMs}, ${expiresAtMs}, ${null}
                )
              `;

            return {
              worker: descriptorOfRow(existing),
              enrollmentToken,
              credentialId,
            } satisfies RotatedWorkerCredential;
          }),
        )
        .pipe(Effect.mapError(mapStoreError("Rotate worker credential", workerId)));
    });

  // R2-S2-01 item 5: Allow a revoked worker to authenticate with its validly signed (now-revoked)
  // enrollment token solely to report workspace wipe completion so `wipePending` can clear.
  const confirmWorkspaceWipe: WorkerRegistryAdmin["Service"]["confirmWorkspaceWipe"] = Effect.fn(
    "WorkerRegistry.confirmWorkspaceWipe",
  )(function* (input) {
    const atMs = yield* currentTimeMs(input.wipedAtMs);
    const trimmedToken = input.bearerToken.trim();
    const row = yield* selectWorkerRow(input.workerId).pipe(
      Effect.mapError(mapStoreError("Lookup worker", input.workerId)),
    );
    if (row === undefined) {
      return yield* new WorkerRegistryError({
        reason: "not_found",
        workerId: input.workerId,
        message: `Worker ${input.workerId} not found.`,
      });
    }
    if (trimmedToken.length === 0) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId: input.workerId,
        message: `Missing bearer token for worker ${input.workerId}.`,
      });
    }
    const parsed = parseSignedWorkerToken(trimmedToken);
    if (
      parsed === null ||
      parsed.payload.wid !== input.workerId ||
      parsed.payload.kind !== "enrollment" ||
      parsed.payload.kid !== keyId
    ) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId: input.workerId,
        message: `Malformed or mismatched enrollment token for worker ${input.workerId}.`,
      });
    }
    const expectedSig = hmacBase64Url(signingSecret, parsed.signingInput);
    if (!timingSafeEqualString(parsed.signature, expectedSig)) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId: input.workerId,
        message: `Invalid bearer token signature for worker ${input.workerId}.`,
      });
    }
    if (parsed.payload.exp !== undefined && parsed.payload.exp <= atMs) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId: input.workerId,
        message: `Bearer token for worker ${input.workerId} has expired.`,
      });
    }
    const tokenHash = sha256Hex(trimmedToken);
    const creds = yield* sql<CredentialRow>`
        SELECT
          credential_id, worker_id, kind, project_id, token_sha256,
          issued_at_ms, expires_at_ms, revoked_at_ms
        FROM factory_fleet_worker_credentials
        WHERE worker_id = ${input.workerId}
          AND credential_id = ${parsed.payload.cid}
      `.pipe(Effect.mapError(mapStoreError("Lookup worker credential", input.workerId)));
    const cred = creds[0];
    if (
      cred === undefined ||
      cred.kind !== "enrollment" ||
      !timingSafeEqualString(cred.token_sha256, tokenHash)
    ) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId: input.workerId,
        message: `Invalid enrollment credential for worker ${input.workerId}.`,
      });
    }

    return yield* recordWorkspaceWipe({
      workerId: input.workerId,
      verifiedClean: input.verifiedClean,
      ...(input.note === undefined ? {} : { note: input.note }),
      wipedAtMs: atMs,
    });
  });

  const portService = WorkerRegistryPort.of({
    enroll,
    checkIn,
    updateLabels,
    drain,
    revoke,
    recordWorkspaceWipe,
    getWorker,
    listWorkers,
    issueShortLivedCredential,
    authenticateWorkerToken,
  });

  const adminService = WorkerRegistryAdmin.of({
    reactivateWorker,
    rotateWorkerCredential,
    confirmWorkspaceWipe,
  });

  adminHandleByPort.set(portService, adminService);
  return { portService, adminService };
});

export const layerWith = (
  options?: WorkerRegistryOptions,
): Layer.Layer<WorkerRegistryPort, never, SqlClient.SqlClient> =>
  Layer.effect(
    WorkerRegistryPort,
    make(options).pipe(Effect.map(({ portService }) => portService)),
  );

export const layerWithAdmin = (
  options?: WorkerRegistryOptions,
): Layer.Layer<WorkerRegistryPort | WorkerRegistryAdmin, never, SqlClient.SqlClient> => {
  const portLayer = layerWith(options);
  const adminOnlyLayer = Layer.effect(
    WorkerRegistryAdmin,
    Effect.gen(function* () {
      const port = yield* WorkerRegistryPort;
      const admin = getWorkerRegistryAdmin(port);
      if (admin === null) {
        return yield* Effect.die("WorkerRegistryAdmin missing on WorkerRegistryPort instance");
      }
      return admin;
    }),
  );
  return Layer.provideMerge(adminOnlyLayer, portLayer);
};

export const layer: Layer.Layer<WorkerRegistryPort, never, SqlClient.SqlClient> = layerWith();

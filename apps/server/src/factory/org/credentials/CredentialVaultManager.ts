import { serverValue } from "../../ServerEnvironment.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- AES-256-GCM encryption and SHA-256 fingerprints for credential vault.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Encrypted file vault persistence with 0600 atomic writes.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Vault parent directory path handling.
import * as NodePath from "node:path";

import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  type CredentialRecordView,
  type CredentialStatus,
  OrgCredentialId,
} from "@t3tools/contracts/factoryOrg";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { configuredVault } from "./VaultKvV2.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { AuditLogPort } from "../../ops/audit/AuditLogPort.ts";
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
} from "./CredentialStatusPort.ts";

const isCredentialStatusPortError = Schema.is(CredentialStatusPortError);

const DEFAULT_ALLOWED_SECRET_ENV_PREFIXES: ReadonlyArray<string> = [
  "T3_FACTORY_TENANT_SECRET_",
  "FACTORY_INTAKE_",
  "LIVE_TEST_",
];

const DEFAULT_MAX_SECRET_FILE_BYTES = 64 * 1024;

const BLOCKED_SECRET_ENV_NAMES = new Set<string>([
  "T3CODE_FACTORY_VAULT_KV_V2",
  "T3_FACTORY_VAULT_MASTER_KEY_HEX",
  "T3_FACTORY_AUDIT_HMAC_KEY",
  "T3_FACTORY_CREDENTIAL_FINGERPRINT_KEY",
  "T3_FACTORY_SECRETS_DIR",
  "T3_FACTORY_STATE_DIR",
  "PATH",
  "HOME",
  "SHELL",
  "USER",
  "TMPDIR",
  "PWD",
]);

const GENERIC_SECRET_FILE_ERROR_MESSAGE = "Secret file reference could not be resolved.";
const GENERIC_SECRET_ENV_ERROR_MESSAGE = "Secret environment reference could not be resolved.";

const sha256Hex = (value: string): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

const writeSecretKeyFileSync = (keyFilePath: string, keyHex: string): void => {
  const dir = NodePath.dirname(keyFilePath);
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpKeyPath = `${keyFilePath}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
  const fd = NodeFS.openSync(tmpKeyPath, "w", 0o600);
  try {
    NodeFS.writeFileSync(fd, keyHex, "utf8");
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
  NodeFS.renameSync(tmpKeyPath, keyFilePath);
};

const loadOrCreateKeyFileSync = (keyFilePath: string): string => {
  if (NodeFS.existsSync(keyFilePath)) {
    const existing = NodeFS.readFileSync(keyFilePath, "utf8").trim();
    if (existing.length > 0) return existing;
  }
  const generated = NodeCrypto.randomBytes(32).toString("hex");
  writeSecretKeyFileSync(keyFilePath, generated);
  return generated;
};

const deriveFingerprintKeyFromMaster = (masterKeyHex: string): Buffer =>
  NodeCrypto.createHmac("sha256", Buffer.from(masterKeyHex, "hex"))
    .update("t3-factory-credential-fingerprint-v1", "utf8")
    .digest();

const resolveVaultFingerprintHmacKey = (
  requireStable: boolean,
  options: {
    readonly fingerprintHmacKey?: string | Uint8Array;
    readonly stateDir?: string;
    readonly masterKeyHex?: string;
  },
): string | Uint8Array => {
  if (options.fingerprintHmacKey?.length) {
    return options.fingerprintHmacKey;
  }
  const envKey = serverValue("T3_FACTORY_CREDENTIAL_FINGERPRINT_KEY")?.trim();
  if (envKey !== undefined && envKey.length > 0) {
    return envKey;
  }
  const explicitMasterHex =
    options.masterKeyHex?.trim() || serverValue("T3_FACTORY_VAULT_MASTER_KEY_HEX")?.trim() || "";
  if (explicitMasterHex.length === 64 && /^[0-9a-fA-F]{64}$/.test(explicitMasterHex)) {
    return deriveFingerprintKeyFromMaster(explicitMasterHex);
  }
  if (options.stateDir !== undefined) {
    const masterKeyPath = NodePath.join(options.stateDir, "factory-vault.key");
    if (NodeFS.existsSync(masterKeyPath)) {
      const persistedMaster = NodeFS.readFileSync(masterKeyPath, "utf8").trim();
      if (persistedMaster.length === 64 && /^[0-9a-fA-F]{64}$/.test(persistedMaster)) {
        return deriveFingerprintKeyFromMaster(persistedMaster);
      }
    }
    const fpKeyPath = NodePath.join(options.stateDir, "factory-vault-fingerprint.key");
    return loadOrCreateKeyFileSync(fpKeyPath);
  }
  if (requireStable)
    throw new CredentialStatusPortError({
      reason: "store",
      message:
        "External credential storage requires a stable fingerprint key or durable state directory.",
    });
  // Ephemeral random key per in-memory vault instance — never a public static constant.
  return NodeCrypto.randomBytes(32);
};

const computeCredentialFingerprint = (
  secretValue: string,
  hmacKey: string | Uint8Array,
): Sha256Hex => NodeCrypto.createHmac("sha256", hmacKey).update(secretValue, "utf8").digest("hex");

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
  | "vault_kv_v2"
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
    const fd = NodeFS.openSync(tmpPath, "w", 0o600);
    try {
      NodeFS.writeFileSync(fd, encoded, "utf8");
      NodeFS.fsyncSync(fd);
    } finally {
      NodeFS.closeSync(fd);
    }
    NodeFS.renameSync(tmpPath, options.filePath);
  };

  const wrap = <A>(
    operation: string,
    thunk: () => A,
  ): Effect.Effect<A, CredentialStatusPortError> =>
    Effect.try({
      try: thunk,
      catch: () =>
        new CredentialStatusPortError({
          reason: "store",
          message: `Encrypted file backend ${operation} failed.`,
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

/**
 * Persists or loads a 32-byte AES-256-GCM master key in `<stateDir>/factory-vault.key` (mode 0600),
 * or uses `T3_FACTORY_VAULT_MASTER_KEY_HEX` when configured, and returns a durable
 * `EncryptedFileSecretBackend` storing encrypted secret material at `<stateDir>/factory-vault.enc.json`.
 */
function makeDurableEncryptedFileSecretBackend(options: {
  readonly stateDir: string;
  readonly masterKeyHex?: string;
}): CredentialSecretBackend {
  const vaultFilePath = NodePath.join(options.stateDir, "factory-vault.enc.json");
  const keyFilePath = NodePath.join(options.stateDir, "factory-vault.key");

  let masterKeyHex =
    options.masterKeyHex?.trim() || serverValue("T3_FACTORY_VAULT_MASTER_KEY_HEX")?.trim() || "";
  if (masterKeyHex.length === 0) {
    NodeFS.mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
    if (NodeFS.existsSync(keyFilePath)) {
      masterKeyHex = NodeFS.readFileSync(keyFilePath, "utf8").trim();
    } else {
      masterKeyHex = NodeCrypto.randomBytes(32).toString("hex");
      const tmpKeyPath = `${keyFilePath}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
      const fd = NodeFS.openSync(tmpKeyPath, "w", 0o600);
      try {
        NodeFS.writeFileSync(fd, masterKeyHex, "utf8");
        NodeFS.fsyncSync(fd);
      } finally {
        NodeFS.closeSync(fd);
      }
      NodeFS.renameSync(tmpKeyPath, keyFilePath);
    }
  }

  return makeEncryptedFileSecretBackend({
    filePath: vaultFilePath,
    masterKeyHex,
  });
}

export interface SecretMaterialRefResolverOptions {
  /** When true (default), rejects raw plaintext strings that lack `env:`, `file:`, or `vault:` prefix. */
  readonly strictReferenceMode?: boolean;
  /** Optional environment map override for `env:` references (defaults to `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * Explicit directory root permitted for `file:` secret references.
   * Defaults to `T3_FACTORY_SECRETS_DIR`. When unset, `file:` references are strictly refused.
   */
  readonly allowedSecretsDir?: string;
  /**
   * Explicit allowlist of environment variable name prefixes permitted for `env:` references.
   * Defaults to `DEFAULT_ALLOWED_SECRET_ENV_PREFIXES`.
   */
  readonly allowedEnvPrefixes?: ReadonlyArray<string>;
  /** Optional explicit allowlist of exact environment variable names permitted for `env:` references. */
  readonly allowedEnvNames?: ReadonlyArray<string>;
  /** Maximum byte size for `file:` secret files before reading (defaults to 64 KiB). */
  readonly maxFileBytes?: number;
  /** Optional vault lookup for `vault:` references. */
  readonly vaultLookup?: (
    vaultKey: string,
  ) => Effect.Effect<Option.Option<string>, CredentialStatusPortError>;
}

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const isAllowedSecretEnvVar = (
  varName: string,
  allowedPrefixes: ReadonlyArray<string>,
  allowedNames?: ReadonlyArray<string>,
): boolean => {
  if (
    BLOCKED_SECRET_ENV_NAMES.has(varName.toUpperCase()) ||
    /^(?:T3CODE_FACTORY_|FACTORY_LIVE_SFU_|FACTORY_WORKER_)/i.test(varName)
  ) {
    return false;
  }
  if (allowedNames !== undefined && allowedNames.includes(varName)) {
    return true;
  }
  return allowedPrefixes.some((prefix) => prefix.length > 0 && varName.startsWith(prefix));
};

const readBoundedContainedSecretFile = async (
  rawFilePath: string,
  allowedSecretsDir: string,
  maxFileBytes: number,
): Promise<string> => {
  if (rawFilePath.length === 0 || rawFilePath.includes("\0")) {
    throw new Error("invalid_path");
  }
  const rootReal = await NodeFS.promises.realpath(allowedSecretsDir);
  const candidatePath = NodePath.isAbsolute(rawFilePath)
    ? rawFilePath
    : NodePath.resolve(rootReal, rawFilePath);

  // Verify realpath containment strictly inside allowedSecretsDir (blocks `..` and escaping symlinks).
  const targetReal = await NodeFS.promises.realpath(candidatePath);
  const rel = NodePath.relative(rootReal, targetReal);
  if (rel.length === 0 || rel.startsWith("..") || NodePath.isAbsolute(rel)) {
    throw new Error("path_escapes_root");
  }

  // Reject special files (/dev/zero, FIFOs, sockets, directories) and oversized files BEFORE reading.
  const lstatInfo = await NodeFS.promises.lstat(targetReal);
  if (!lstatInfo.isFile()) {
    throw new Error("not_regular_file");
  }
  const statInfo = await NodeFS.promises.stat(targetReal);
  if (!statInfo.isFile() || statInfo.size <= 0 || statInfo.size > maxFileBytes) {
    throw new Error("invalid_file_size_or_type");
  }

  const handle = await NodeFS.promises.open(targetReal, "r");
  try {
    const fstatInfo = await handle.stat();
    if (!fstatInfo.isFile() || fstatInfo.size <= 0 || fstatInfo.size > maxFileBytes) {
      throw new Error("invalid_handle_size_or_type");
    }
    const buf = Buffer.alloc(fstatInfo.size);
    let offset = 0;
    while (offset < fstatInfo.size) {
      const { bytesRead } = await handle.read(buf, offset, fstatInfo.size - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const content = buf
      .subarray(0, offset)
      .toString("utf8")
      .replace(/\r?\n$/, "");
    if (content.length === 0) {
      throw new Error("empty_secret_file");
    }
    return content;
  } finally {
    await handle.close();
  }
};

/**
 * Resolves a credential reference (`env:<VAR>`, `file:<PATH>`, `vault:<KEY>`) strictly server-side.
 * Rejects raw plaintext values when `strictReferenceMode` is enabled (S3-07), constrains `file:`
 * to `allowedSecretsDir` with async bounded regular-file reads, and restricts `env:` to explicit
 * allowlisted prefixes/names with sanitized non-oracle errors (R2-S3-01).
 */
export const resolveSecretMaterialRef = Effect.fn(
  "CredentialVaultManager.resolveSecretMaterialRef",
)(function* (
  ref: string,
  options: SecretMaterialRefResolverOptions = {},
): Effect.fn.Return<string, CredentialStatusPortError> {
  const trimmed = ref.trim();
  if (trimmed.length === 0) {
    return yield* new CredentialStatusPortError({
      reason: "invalid_input",
      message: "secretMaterialRef must be non-empty.",
    });
  }

  const strictReferenceMode = options.strictReferenceMode ?? true;

  if (trimmed.startsWith("env:")) {
    const varName = trimmed.slice(4).trim();
    const allowedPrefixes = options.allowedEnvPrefixes ?? DEFAULT_ALLOWED_SECRET_ENV_PREFIXES;
    if (
      !ENV_VAR_NAME_RE.test(varName) ||
      !isAllowedSecretEnvVar(varName, allowedPrefixes, options.allowedEnvNames)
    ) {
      return yield* new CredentialStatusPortError({
        reason: "invalid_input",
        message: GENERIC_SECRET_ENV_ERROR_MESSAGE,
      });
    }
    const resolved = options.env === undefined ? serverValue(varName) : options.env[varName];
    if (resolved === undefined || resolved.length === 0) {
      return yield* new CredentialStatusPortError({
        reason: "invalid_input",
        message: GENERIC_SECRET_ENV_ERROR_MESSAGE,
      });
    }
    return resolved;
  }

  if (trimmed.startsWith("file:")) {
    const filePath = trimmed.slice(5).trim();
    const envSecretsDirOpt = yield* Config.option(Config.String("T3_FACTORY_SECRETS_DIR")).pipe(
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    const allowedSecretsDir =
      options.allowedSecretsDir?.trim() || Option.getOrUndefined(envSecretsDirOpt)?.trim() || "";
    const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_SECRET_FILE_BYTES;
    if (filePath.length === 0 || allowedSecretsDir.length === 0 || maxFileBytes <= 0) {
      return yield* new CredentialStatusPortError({
        reason: "invalid_input",
        message: GENERIC_SECRET_FILE_ERROR_MESSAGE,
      });
    }
    return yield* Effect.tryPromise({
      try: () => readBoundedContainedSecretFile(filePath, allowedSecretsDir, maxFileBytes),
      catch: () =>
        new CredentialStatusPortError({
          reason: "invalid_input",
          message: GENERIC_SECRET_FILE_ERROR_MESSAGE,
        }),
    });
  }

  if (trimmed.startsWith("vault:")) {
    const vaultKey = trimmed.slice(6).trim();
    if (vaultKey.length === 0) {
      return yield* new CredentialStatusPortError({
        reason: "invalid_input",
        message: "vault: secretMaterialRef requires a non-empty key.",
      });
    }
    if (options.vaultLookup === undefined) {
      return yield* new CredentialStatusPortError({
        reason: "invalid_input",
        message: "External vault lookup is not configured.",
      });
    }
    const foundOpt = yield* options.vaultLookup(vaultKey).pipe(
      Effect.tapError((cause) => Effect.logWarning("Vault reference lookup failed", { cause })),
      Effect.mapError(
        () =>
          new CredentialStatusPortError({
            reason: "store",
            message: "Vault reference could not be resolved.",
          }),
      ),
    );
    if (Option.isNone(foundOpt) || foundOpt.value.length === 0) {
      return yield* new CredentialStatusPortError({
        reason: "not_found",
        message: "Vault reference could not be resolved.",
      });
    }
    return foundOpt.value;
  }

  if (strictReferenceMode) {
    return yield* new CredentialStatusPortError({
      reason: "invalid_input",
      message:
        "Raw secret material is rejected in strict reference mode. Use an env:, file:, or vault: reference.",
    });
  }

  return trimmed;
});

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
      catch: () =>
        new CredentialStatusPortError({
          reason: "store",
          message: `OS keychain backend ${operation} failed.`,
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
  /** Pluggable backend storing secret bytes outside SQLite (defaults to encrypted file when `stateDir` is set, else in-memory). */
  readonly backend?: CredentialSecretBackend;
  /** Optional state directory for durable AES-256-GCM `EncryptedFileSecretBackend`. */
  readonly stateDir?: string;
  /** Optional 64-char hex master key for `EncryptedFileSecretBackend` when `stateDir` is set. */
  readonly masterKeyHex?: string;
  /** Optional HMAC key for credential fingerprints (defaults to server HMAC key). */
  readonly fingerprintHmacKey?: string | Uint8Array;
  /** When true, refuses to initialize without a durable (non-in-memory) secret backend. */
  readonly requireDurableBackend?: boolean;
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
          message: `${operation} failed.`,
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

export interface RetireCredentialInput {
  readonly projectId: ProjectId;
  readonly secretName: string;
  readonly credentialId?: OrgCredentialId;
  readonly reason?: string;
  readonly actorId: SteeringAuthorId;
  readonly nowMs?: number;
}

/**
 * E-6 SQLite-backed credential vault manager implementing `CredentialStatusPort`.
 * Plaintext secrets live strictly in the configured backend; rotations hot-swap atomically and
 * revocations immediately block outbound claims, terminate active sessions, and trigger reconciliation.
 */
export class CredentialVaultManager extends Context.Service<
  CredentialVaultManager,
  CredentialStatusPort["Service"] & {
    readonly lookupOperatorImport?: (
      projectId: ProjectId,
      actorId: SteeringAuthorId,
      alias: string,
    ) => Effect.Effect<Option.Option<string>, CredentialStatusPortError>;
    readonly retireCredential: (
      input: RetireCredentialInput,
    ) => Effect.Effect<RevokeCredentialResult, CredentialStatusPortError>;
    readonly getRevocationHistory: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<CredentialRevocationRecord>, CredentialStatusPortError>;
    readonly verifyActiveCredentialsMaterial: () => Effect.Effect<
      ReadonlyArray<OrgCredentialId>,
      CredentialStatusPortError
    >;
  }
>()("t3/factory/org/credentials/CredentialVaultManager") {}

const make = Effect.fn("CredentialVaultManager.make")(function* (
  options: CredentialVaultManagerOptions = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const external = options.backend === undefined ? yield* configuredVault : undefined;
  const localBackend =
    options.backend ??
    (options.stateDir !== undefined
      ? makeDurableEncryptedFileSecretBackend({
          stateDir: options.stateDir,
          ...(options.masterKeyHex !== undefined ? { masterKeyHex: options.masterKeyHex } : {}),
        })
      : makeInMemorySecretBackend());
  const backend = external?.backend ?? localBackend;
  // Switching storage never reinterprets old keys in another backend.
  const materialBackend = (row: CredentialVersionRow) => {
    if (row.backend_kind === "vault_kv_v2") {
      if (
        external &&
        row.backend_key.startsWith(external.prefix(row.project_id, row.created_by, row.secret_name))
      )
        return Effect.succeed(external.backend);
    } else if (row.backend_kind === localBackend.kind) return Effect.succeed(localBackend);
    return Effect.fail(
      new CredentialStatusPortError({
        reason: "store",
        message: "Credential storage binding unavailable.",
      }),
    );
  };
  const destroy = (row: CredentialVersionRow) =>
    Effect.flatMap(materialBackend(row), (store) => store.deleteSecret(row.backend_key));
  if (options.requireDurableBackend && backend.kind === "in_memory") {
    return yield* Effect.die(
      new CredentialStatusPortError({
        reason: "store",
        message:
          "CredentialVaultManager requires a durable secret backend (encrypted_file, os_keychain, or operator_env).",
      }),
    );
  }
  const fingerprintHmacKey = resolveVaultFingerprintHmacKey(!!external, options);
  const readMaterial = Effect.fn("CredentialVaultManager.readMaterial")(function* (
    row: CredentialVersionRow,
  ) {
    const store = yield* materialBackend(row);
    const secret = yield* store.getSecret(row.backend_key);
    if (
      store.kind === "vault_kv_v2" &&
      Option.isSome(secret) &&
      computeCredentialFingerprint(secret.value, fingerprintHmacKey) !== row.fingerprint_sha256
    )
      return yield* new CredentialStatusPortError({
        reason: "store",
        message: "External credential verification failed.",
      });
    return secret;
  });
  const constructedAuditLog = yield* Effect.serviceOption(AuditLogPort);
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);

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

    const secretOpt = yield* readMaterial(active);
    if (Option.isNone(secretOpt)) {
      return yield* new CredentialStatusPortError({
        reason: "not_found",
        credentialId: active.credential_id,
        message: `Secret material for credential ${active.credential_id} is missing from ${active.backend_kind} backend.`,
      });
    }

    // A slow backend read can straddle a rotation or revocation from another connection.
    const stillActive = yield* sql`
      SELECT 1 FROM factory_org_credential_versions
      WHERE credential_id = ${active.credential_id} AND status = 'active'
    `.pipe(Effect.mapError(mapVaultStoreError("Recheck resolved credential")));
    if (!stillActive.length) {
      return yield* new CredentialStatusPortError({
        reason: "credential_revoked",
        message: "Credential changed during lookup. Resolve the current version again.",
      });
    }

    const resolved: CachedHotSecret = {
      credentialId: OrgCredentialId.make(active.credential_id),
      projectId: ProjectId.make(active.project_id),
      secretName: active.secret_name,
      version: active.version,
      secretValue: secretOpt.value,
    };
    if (active.backend_kind !== "vault_kv_v2") activeSecretCache.set(key, resolved);
    return resolved;
  });

  const listCredentials: CredentialStatusPort["Service"]["listCredentials"] = Effect.fn(
    "CredentialVaultManager.listCredentials",
  )(function* (projectId, listOptions) {
    const nowMs = yield* currentTimeMs();
    const expired = yield* sql<CredentialVersionRow>`
      UPDATE factory_org_credential_versions
      SET status = 'revoked', revoked_at_ms = COALESCE(grace_until_ms, ${nowMs}), grace_until_ms = NULL
      WHERE project_id = ${projectId} AND status = 'rotated_grace'
        AND (grace_until_ms IS NULL OR grace_until_ms <= ${nowMs})
      RETURNING *
    `.pipe(Effect.mapError(mapVaultStoreError("Expire credential grace periods")));
    for (const row of expired) {
      yield* terminateActiveSessionsForCredential(OrgCredentialId.make(row.credential_id));
      yield* destroy(row).pipe(Effect.ignore);
    }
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
    const nowMs = yield* currentTimeMs(input.nowMs);
    const gracePeriodMs = input.gracePeriodMs ?? 0;
    if (
      !Number.isSafeInteger(gracePeriodMs) ||
      gracePeriodMs < 0 ||
      !Number.isSafeInteger(nowMs + gracePeriodMs)
    ) {
      return yield* new CredentialStatusPortError({
        reason: "invalid_input",
        message: "Grace must be a non-negative whole number of milliseconds with a safe deadline.",
      });
    }

    const requireConfiguredBackend = (rows: readonly CredentialVersionRow[]) =>
      !external && rows.some((row) => row.backend_kind === "vault_kv_v2")
        ? Effect.fail(
            new CredentialStatusPortError({
              reason: "store",
              message: "Restore external credential storage before rotating this secret.",
            }),
          )
        : Effect.void;
    if (!external)
      yield* requireConfiguredBackend(yield* loadVersionsForSecret(input.projectId, secretName));
    const fingerprintSha256 = computeCredentialFingerprint(input.secretValue, fingerprintHmacKey);
    // S3-20: Use a globally unique staging key so concurrent rotations can NEVER collide or delete a winner's secret.
    const backendKey = external
      ? external.prefix(input.projectId, input.actorId, secretName) + NodeCrypto.randomUUID()
      : `${input.projectId}:${secretName}:${NodeCrypto.randomUUID()}`;

    // Write secret material into pluggable backend BEFORE committing metadata swap in SQLite.
    yield* backend.putSecret(backendKey, input.secretValue);

    const priorNextStatus: CredentialStatus = gracePeriodMs > 0 ? "rotated_grace" : "revoked";
    const priorGraceUntilMs = gracePeriodMs > 0 ? nowMs + gracePeriodMs : null;
    const priorRevokedAtMs = gracePeriodMs > 0 ? null : nowMs;

    const { insertedView, previousVersion, priorActiveVersions } = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          // S3-20: Allocate version INSIDE the SQLite transaction so concurrent rotations serialize cleanly.
          const existingInTx = yield* sql<CredentialVersionRow>`
            SELECT credential_id, project_id, secret_name, version, status, fingerprint_sha256,
                   backend_kind, backend_key, grace_until_ms, created_by, created_at_ms,
                   rotated_at_ms, revoked_at_ms
            FROM factory_org_credential_versions
            WHERE project_id = ${input.projectId} AND secret_name = ${secretName}
            ORDER BY version ASC
          `;
          yield* requireConfiguredBackend(existingInTx);
          const prevVer = existingInTx.at(-1)?.version ?? null;
          const nextVersion = (prevVer ?? 0) + 1;
          const credentialId = OrgCredentialId.make(
            `cred:${input.projectId}:${secretName}:v${nextVersion}`,
          );
          const rotatedAtMs = prevVer === null ? null : nowMs;
          const priorKeys = existingInTx.filter((row) => row.status === "active");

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
            insertedView: {
              credentialId,
              projectId: input.projectId,
              secretName: TrimmedNonEmptyString.make(secretName),
              version: nextVersion,
              status: "active" as const,
              fingerprintSha256,
              rotatedAtMs,
              revokedAtMs: null,
            } satisfies CredentialRecordView,
            previousVersion: prevVer,
            priorActiveVersions: priorKeys,
          };
        }),
      )
      .pipe(
        Effect.tapError(() => backend.deleteSecret(backendKey).pipe(Effect.ignore)),
        Effect.mapError(mapVaultStoreError("Commit credential rotation")),
      );

    // Atomic hot swap in memory so the very next call uses the rotated secret without restart.
    if (!external)
      activeSecretCache.set(cacheKeyFor(input.projectId, secretName), {
        credentialId: insertedView.credentialId,
        projectId: input.projectId,
        secretName,
        version: insertedView.version,
        secretValue: input.secretValue,
      });

    // If previous active version was revoked immediately (no grace period), wipe its secret from backend.
    if (gracePeriodMs === 0) {
      for (const prior of priorActiveVersions) {
        yield* terminateActiveSessionsForCredential(OrgCredentialId.make(prior.credential_id));
        yield* destroy(prior).pipe(Effect.ignore);
      }
    }

    yield* appendAuditIfPresent({
      actorId: input.actorId,
      projectId: input.projectId,
      entityId: insertedView.credentialId,
      summary: `Rotated credential ${secretName} to v${insertedView.version} (previous=${previousVersion ?? "none"})`,
      payloadText: `${insertedView.credentialId}|${fingerprintSha256}|${insertedView.version}`,
      createdAtMs: nowMs,
    });

    return {
      credential: insertedView,
      previousVersion,
    } satisfies RotateCredentialResult;
  });

  const revokeVersions = Effect.fn("CredentialVaultManager.revoke")(function* (
    input: RevokeCredentialInput,
    retirement: boolean,
  ) {
    const secretName = input.secretName.trim();
    const reason = input.reason.trim();
    if (!retirement && reason.startsWith("retired:")) {
      return yield* new CredentialStatusPortError({
        reason: "invalid_input",
        message: "The retirement prefix is reserved.",
      });
    }
    if (secretName.length === 0 || reason.length === 0) {
      return yield* new CredentialStatusPortError({
        reason: "invalid_input",
        message: "secretName and reason must be non-empty.",
      });
    }

    const nowMs = yield* currentTimeMs(input.nowMs);

    // Cleanup must target exactly the versions changed by this statement, even during rotation.
    const changed = yield* sql<CredentialVersionRow>`
      UPDATE factory_org_credential_versions
      SET status = 'revoked', revoked_at_ms = COALESCE(revoked_at_ms, ${nowMs}), grace_until_ms = NULL
      WHERE project_id = ${input.projectId} AND secret_name = ${secretName}
        AND (${input.credentialId ?? null} IS NULL OR credential_id = ${input.credentialId ?? null})
        AND status != 'revoked'
      RETURNING *
    `.pipe(Effect.mapError(mapVaultStoreError("Revoke credential versions")));
    const targetsToRevoke =
      changed.length > 0
        ? changed
        : (yield* loadVersionsForSecret(input.projectId, secretName))
            .filter(
              (row) =>
                row.status === "revoked" &&
                (input.credentialId === undefined || row.credential_id === input.credentialId),
            )
            .slice(-1);
    const primaryTarget = targetsToRevoke.toSorted((a, b) => b.version - a.version)[0];
    if (!primaryTarget) {
      return yield* new CredentialStatusPortError({
        reason: "not_found",
        message: "Credential not found in this project.",
      });
    }
    const targetId = OrgCredentialId.make(primaryTarget.credential_id);

    // Evict from hot-swap cache and wipe secret material from backend for all revoked versions.
    const cacheKey = cacheKeyFor(input.projectId, primaryTarget.secret_name);
    const cached = activeSecretCache.get(cacheKey);
    if (
      cached !== undefined &&
      targetsToRevoke.some((row) => row.credential_id === cached.credentialId)
    ) {
      activeSecretCache.delete(cacheKey);
    }

    let terminatedSessionsCount = 0;
    let reconciliationTriggeredCount = 0;
    let cleanupFailed = false;
    for (const target of targetsToRevoke) {
      const credentialId = OrgCredentialId.make(target.credential_id);
      terminatedSessionsCount += yield* terminateActiveSessionsForCredential(credentialId);
      if (!(yield* Effect.isSuccess(destroy(target)))) {
        cleanupFailed = true;
      }
      if (options.onRevokeReconcile) {
        reconciliationTriggeredCount += yield* options.onRevokeReconcile({
          credentialId,
          projectId: input.projectId,
          secretName,
          reason,
          actorId: input.actorId,
          revokedAtMs: nowMs,
        });
      }
    }

    // Record durable revocation audit row.
    yield* sql`
      INSERT INTO factory_org_credential_revocations (
        credential_id, project_id, secret_name, reason, revoked_by, revoked_at_ms,
        terminated_sessions_count, reconciliation_triggered_count
      ) VALUES (
        ${targetId}, ${input.projectId}, ${primaryTarget.secret_name}, ${reason},
        ${input.actorId}, ${nowMs}, ${terminatedSessionsCount}, ${reconciliationTriggeredCount}
      )
    `.pipe(Effect.mapError(mapVaultStoreError("Insert credential revocation record")));

    yield* appendAuditIfPresent({
      actorId: input.actorId,
      projectId: input.projectId,
      entityId: targetId,
      summary: `Revoked credential ${primaryTarget.secret_name} v${primaryTarget.version} (${targetsToRevoke.length} version(s)): ${reason}`,
      payloadText: `${targetId}|${reason}|${terminatedSessionsCount}|${reconciliationTriggeredCount}`,
      createdAtMs: nowMs,
    });

    if (cleanupFailed) {
      return yield* new CredentialStatusPortError({
        reason: "store",
        credentialId: targetId,
        message:
          "Access revoked. Backend cleanup is incomplete. Check vault access and retry revocation by version.",
      });
    }

    const updatedView: CredentialRecordView = {
      credentialId: targetId,
      projectId: input.projectId,
      secretName: TrimmedNonEmptyString.make(primaryTarget.secret_name),
      version: primaryTarget.version,
      status: "revoked",
      fingerprintSha256: primaryTarget.fingerprint_sha256,
      rotatedAtMs: primaryTarget.rotated_at_ms,
      revokedAtMs: primaryTarget.revoked_at_ms ?? nowMs,
    };

    return {
      credential: updatedView,
      terminatedSessionsCount,
      reconciliationTriggeredCount,
    } satisfies RevokeCredentialResult;
  });

  const revoke: CredentialStatusPort["Service"]["revoke"] = (input) => revokeVersions(input, false);

  const retireCredential: CredentialVaultManager["Service"]["retireCredential"] = Effect.fn(
    "CredentialVaultManager.retireCredential",
  )(function* (input: RetireCredentialInput) {
    const rawReason = input.reason?.trim() ?? "";
    const retiredReason =
      rawReason.length === 0
        ? "retired: credential retired"
        : rawReason.startsWith("retired:")
          ? rawReason
          : `retired: ${rawReason}`;
    return yield* revokeVersions(
      {
        projectId: input.projectId,
        secretName: input.secretName,
        ...(input.credentialId !== undefined ? { credentialId: input.credentialId } : {}),
        reason: retiredReason,
        actorId: input.actorId,
        ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
      },
      true,
    );
  });

  const hasSqliteTable = (tableName: string) =>
    sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${tableName}
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(mapVaultStoreError(`Check ${tableName} table`)),
    );

  const tableHasColumn = (tableName: string, columnName: string) =>
    sql<{ readonly name: string }>`
      SELECT name FROM pragma_table_info(${tableName}) WHERE name = ${columnName} LIMIT 1
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(mapVaultStoreError(`Check column ${tableName}.${columnName}`)),
    );

  const resolveProjectForEffectRequest = Effect.fn(
    "CredentialVaultManager.resolveProjectForEffectRequest",
  )(function* (requestId: AssertCredentialForEffectInput["requestId"]) {
    const rolesOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedProjectRoles,
    );
    if (Option.isSome(rolesOpt)) {
      const bound = yield* rolesOpt.value
        .getProjectForRequest(requestId)
        .pipe(Effect.mapError(mapVaultStoreError("Resolve request project via ProjectRolePort")));
      if (Option.isSome(bound)) return bound;
    }

    for (const tableName of ["factory_request_project_map", "factory_request_projects"] as const) {
      if (!(yield* hasSqliteTable(tableName))) continue;
      const rows =
        tableName === "factory_request_project_map"
          ? yield* sql<{ readonly project_id: string }>`
              SELECT project_id FROM factory_request_project_map WHERE request_id = ${requestId} LIMIT 1
            `.pipe(Effect.mapError(mapVaultStoreError("Lookup factory_request_project_map")))
          : yield* sql<{ readonly project_id: string }>`
              SELECT project_id FROM factory_request_projects WHERE request_id = ${requestId} LIMIT 1
            `.pipe(Effect.mapError(mapVaultStoreError("Lookup factory_request_projects")));
      if (rows[0] !== undefined && rows[0].project_id.trim().length > 0) {
        return Option.some(ProjectId.make(rows[0].project_id.trim()));
      }
    }

    // R1: Fall back to thread/request projection tables when factory_request_project_map has no row yet,
    // while still failing closed if the request has no project anywhere.
    if (
      (yield* hasSqliteTable("factory_requests")) &&
      (yield* tableHasColumn("factory_requests", "project_id"))
    ) {
      const rows = yield* sql<{ readonly project_id: string | null }>`
        SELECT project_id FROM factory_requests
        WHERE request_id = ${requestId} AND project_id IS NOT NULL
        LIMIT 1
      `.pipe(Effect.mapError(mapVaultStoreError("Lookup factory_requests.project_id")));
      const pid = rows[0]?.project_id?.trim();
      if (pid !== undefined && pid.length > 0) {
        return Option.some(ProjectId.make(pid));
      }
    }

    const hasFactoryThreads = yield* hasSqliteTable("factory_threads");
    if (yield* hasSqliteTable("orchestration_v2_projection_threads")) {
      const direct = yield* sql<{ readonly project_id: string }>`
        SELECT project_id FROM orchestration_v2_projection_threads
        WHERE thread_id = ${requestId}
        LIMIT 1
      `.pipe(Effect.mapError(mapVaultStoreError("Lookup orchestration_v2_projection_threads")));
      if (direct[0] !== undefined && direct[0].project_id.trim().length > 0) {
        return Option.some(ProjectId.make(direct[0].project_id.trim()));
      }
      if (hasFactoryThreads) {
        const joined = yield* sql<{ readonly project_id: string }>`
          SELECT p.project_id
          FROM factory_threads ft
          JOIN orchestration_v2_projection_threads p ON p.thread_id = ft.thread_id
          WHERE ft.request_id = ${requestId}
          LIMIT 1
        `.pipe(
          Effect.mapError(
            mapVaultStoreError("Lookup orchestration_v2_projection_threads via factory_threads"),
          ),
        );
        if (joined[0] !== undefined && joined[0].project_id.trim().length > 0) {
          return Option.some(ProjectId.make(joined[0].project_id.trim()));
        }
      }
    }

    if (
      (yield* hasSqliteTable("projection_threads")) &&
      (yield* tableHasColumn("projection_threads", "project_id"))
    ) {
      const directLegacy = yield* sql<{ readonly project_id: string }>`
        SELECT project_id FROM projection_threads
        WHERE thread_id = ${requestId}
        LIMIT 1
      `.pipe(Effect.mapError(mapVaultStoreError("Lookup projection_threads")));
      if (directLegacy[0] !== undefined && directLegacy[0].project_id.trim().length > 0) {
        return Option.some(ProjectId.make(directLegacy[0].project_id.trim()));
      }
      if (hasFactoryThreads) {
        const joinedLegacy = yield* sql<{ readonly project_id: string }>`
          SELECT p.project_id
          FROM factory_threads ft
          JOIN projection_threads p ON p.thread_id = ft.thread_id
          WHERE ft.request_id = ${requestId}
          LIMIT 1
        `.pipe(
          Effect.mapError(mapVaultStoreError("Lookup projection_threads via factory_threads")),
        );
        if (joinedLegacy[0] !== undefined && joinedLegacy[0].project_id.trim().length > 0) {
          return Option.some(ProjectId.make(joinedLegacy[0].project_id.trim()));
        }
      }
    }

    if (yield* hasSqliteTable("factory_work_items")) {
      const workItemRows = yield* sql<{ readonly project_id: string }>`
        SELECT project_id FROM factory_work_items
        WHERE request_id = ${requestId}
        LIMIT 1
      `.pipe(Effect.mapError(mapVaultStoreError("Lookup factory_work_items.project_id")));
      if (workItemRows[0] !== undefined && workItemRows[0].project_id.trim().length > 0) {
        return Option.some(ProjectId.make(workItemRows[0].project_id.trim()));
      }
    }

    return Option.none<ProjectId>();
  });

  const assertNotRevokedForEffect: CredentialStatusPort["Service"]["assertNotRevokedForEffect"] =
    Effect.fn("CredentialVaultManager.assertNotRevokedForEffect")(function* (
      input: AssertCredentialForEffectInput,
    ) {
      const nowMs = yield* currentTimeMs();

      // S3-03: Resolve requestId -> projectId when projectId is omitted; fail closed if unresolved!
      let resolvedProjectId: ProjectId | null =
        input.projectId !== undefined && input.projectId !== null ? input.projectId : null;
      if (resolvedProjectId === null) {
        const boundOpt = yield* resolveProjectForEffectRequest(input.requestId);
        if (Option.isSome(boundOpt)) {
          resolvedProjectId = boundOpt.value;
        }
      }

      if (resolvedProjectId === null) {
        return {
          allowed: false,
          credentialId: null,
          reason: `Credential revocation check failed closed: unable to resolve project for request ${input.requestId}.`,
        } satisfies CredentialEffectCheckResult;
      }

      if (input.credentialId !== undefined && input.credentialId !== null) {
        const rows = yield* sql<CredentialVersionRow>`
          SELECT credential_id, project_id, secret_name, version, status, fingerprint_sha256,
                 backend_kind, backend_key, grace_until_ms, created_by, created_at_ms,
                 rotated_at_ms, revoked_at_ms
          FROM factory_org_credential_versions
          WHERE credential_id = ${input.credentialId} AND project_id = ${resolvedProjectId}
            AND (${input.secretName?.trim() ?? null} IS NULL OR secret_name = ${input.secretName?.trim() ?? null})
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
          (row.grace_until_ms === null || nowMs >= row.grace_until_ms);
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

      if (input.secretName !== undefined && input.secretName !== null) {
        const versions = yield* loadVersionsForSecret(resolvedProjectId, input.secretName.trim());
        const active = versions.find((row) => row.status === "active");
        if (active !== undefined) {
          return {
            allowed: true,
            credentialId: OrgCredentialId.make(active.credential_id),
            reason: null,
          } satisfies CredentialEffectCheckResult;
        }
        const latest = versions.at(-1);
        return {
          allowed: false,
          credentialId: latest ? OrgCredentialId.make(latest.credential_id) : null,
          reason: latest
            ? "The requested credential is revoked."
            : "The requested credential was not found.",
        } satisfies CredentialEffectCheckResult;
      }

      const rows = yield* sql<CredentialVersionRow>`
        SELECT credential_id, project_id, secret_name, version, status, fingerprint_sha256,
               backend_kind, backend_key, grace_until_ms, created_by, created_at_ms,
               rotated_at_ms, revoked_at_ms
        FROM factory_org_credential_versions
        WHERE project_id = ${resolvedProjectId}
        ORDER BY secret_name ASC, version ASC
      `.pipe(Effect.mapError(mapVaultStoreError("Check project credentials for effect")));

      const bySecret = new Map<string, Array<CredentialVersionRow>>();
      for (const row of rows) {
        const list = bySecret.get(row.secret_name) ?? [];
        list.push(row);
        bySecret.set(row.secret_name, list);
      }
      let firstActiveCredentialId: OrgCredentialId | null = null;
      for (const [name, list] of bySecret.entries()) {
        const activeEntry = list.find((entry) => entry.status === "active");
        if (activeEntry !== undefined && firstActiveCredentialId === null) {
          firstActiveCredentialId = OrgCredentialId.make(activeEntry.credential_id);
        }
        const latest = list.at(-1);
        if (activeEntry === undefined && latest !== undefined && latest.status === "revoked") {
          // R2-S3-12: Explicitly retired credentials do not halt unrelated project-wide effects
          // (direct use via secretName or credentialId is still strictly blocked above).
          const revRows = yield* sql<{ readonly reason: string }>`
            SELECT reason
            FROM factory_org_credential_revocations
            WHERE credential_id = ${latest.credential_id}
            ORDER BY revocation_id DESC
            LIMIT 1
          `.pipe(Effect.mapError(mapVaultStoreError("Check credential retirement status")));
          if (revRows[0]?.reason.startsWith("retired:")) {
            continue;
          }
          return {
            allowed: false,
            credentialId: OrgCredentialId.make(latest.credential_id),
            reason: `Credential "${name}" for project ${resolvedProjectId} is revoked.`,
          } satisfies CredentialEffectCheckResult;
        }
      }

      return {
        allowed: true,
        credentialId: firstActiveCredentialId,
        reason: null,
      } satisfies CredentialEffectCheckResult;
    });

  const registerActiveSession: CredentialStatusPort["Service"]["registerActiveSession"] = Effect.fn(
    "CredentialVaultManager.registerActiveSession",
  )(function* (input: ActiveCredentialSessionRegistration) {
    const nowMs = yield* currentTimeMs();
    const registered = yield* sql<{ readonly session_id: string }>`
      INSERT INTO factory_org_active_cred_sessions (
        session_id, credential_id, project_id, secret_name, registered_at_ms, terminated_at_ms
      )
      SELECT ${input.sessionId}, credential_id, project_id, secret_name, ${nowMs}, NULL
      FROM factory_org_credential_versions
      WHERE credential_id = ${input.credentialId} AND project_id = ${input.projectId}
        AND secret_name = ${input.secretName}
        AND (status = 'active' OR (status = 'rotated_grace' AND grace_until_ms > ${nowMs}))
      ON CONFLICT (session_id) DO UPDATE SET
        registered_at_ms = excluded.registered_at_ms
        WHERE credential_id = excluded.credential_id AND terminated_at_ms IS NULL
      RETURNING session_id
    `.pipe(Effect.mapError(mapVaultStoreError("Persist active credential session")));
    if (registered.length === 0) {
      return yield* new CredentialStatusPortError({
        reason: "credential_revoked",
        credentialId: input.credentialId,
        message:
          "Session registration refused. Check the credential version, project and session ID.",
      });
    }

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

  const verifyActiveCredentialsMaterial: CredentialVaultManager["Service"]["verifyActiveCredentialsMaterial"] =
    Effect.fn("CredentialVaultManager.verifyActiveCredentialsMaterial")(function* () {
      const activeRows = yield* sql<CredentialVersionRow>`
        SELECT *
        FROM factory_org_credential_versions
        WHERE status = 'active'
        ORDER BY credential_id ASC
      `.pipe(Effect.mapError(mapVaultStoreError("Load active credentials for material check")));

      const missing: Array<OrgCredentialId> = [];
      for (const row of activeRows) {
        const secretOpt = yield* readMaterial(row);
        if (Option.isNone(secretOpt)) {
          missing.push(OrgCredentialId.make(row.credential_id));
        }
      }
      return missing;
    });

  return CredentialVaultManager.of({
    ...(external ? { lookupOperatorImport: external.lookup } : {}),
    resolveActiveSecret,
    listCredentials,
    rotate,
    revoke,
    retireCredential,
    assertNotRevokedForEffect,
    registerActiveSession,
    terminateActiveSessionsForCredential,
    getRevocationHistory,
    verifyActiveCredentialsMaterial,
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

// oxlint-disable effecttsgo/node-builtin-import -- Uses node:crypto for deterministic fixture plan hashing.
import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

/**
 * Declarative fixture seed-plan validation service ported from `damage-control/factory/workers/make_fixture.py`
 * and `damage-control/factory/seedplan.py`.
 *
 * Project-agnostic: enforces schema, safe fixture paths, required account roles, credential redaction,
 * and strictly forbids arbitrary executable seed code authored by models.
 */

const FIXTURE_PLAN_VERSION = 1;
const MAX_FIXTURE_STEPS = 60;
const MAX_FIXTURE_CHECKS = 12;
const MAX_FIXTURE_MEMBERS = 2;
const MAX_FIXTURE_SAVES = 50;
const MAX_FIXTURE_BODY_BYTES = 8 * 1024;
const MAX_FIXTURE_PLAN_BYTES = 64 * 1024;
const MAX_FIXTURE_DAYS = 3650;
const MAX_FIXTURE_PATH_CHARS = 300;
const MAX_FIXTURE_SETUP_CHARS = 2000;

const ALLOWED_FIXTURE_METHODS = ["GET", "POST", "PUT", "DELETE"] as const;
export type FixtureHttpMethod = (typeof ALLOWED_FIXTURE_METHODS)[number];

const DEFAULT_DENIED_PATH_SEGMENTS: ReadonlyArray<string> = [
  "auth",
  "admin",
  "billing",
  "payments",
  "support",
  "oauth",
  "tokens",
  "secrets",
  "keys",
];

export interface FixtureProviderPolicy {
  readonly availableAccountRoles: ReadonlyArray<string>;
  readonly allowedReadPrefixes: ReadonlyArray<string>;
  readonly allowedPostReadTemplates?: ReadonlyArray<string>;
  readonly allowedWriteTemplates: ReadonlyArray<{
    readonly method: Exclude<FixtureHttpMethod, "GET">;
    readonly template: string;
  }>;
  readonly deniedSegments?: ReadonlyArray<string>;
}

export interface FixtureStepSave {
  readonly field: string;
  readonly as: string;
  readonly type: "int" | "str" | "bool";
}

export interface DeclarativeFixtureStep {
  readonly as: string;
  readonly method: FixtureHttpMethod;
  readonly path: string;
  readonly params?: Record<string, unknown>;
  readonly query?: Record<string, unknown>;
  readonly body?: unknown;
  readonly save?: ReadonlyArray<FixtureStepSave>;
  readonly cite?: string;
}

export interface DeclarativeFixtureCheck {
  readonly as: string;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly params?: Record<string, unknown>;
  readonly query?: Record<string, unknown>;
  readonly body?: unknown;
  readonly field?: string;
  readonly eq?: unknown;
  readonly count?: number;
  readonly cite?: string;
}

export interface DeclarativeSeedPlan {
  readonly version: 1;
  readonly setup: string;
  readonly requiredRoles: ReadonlyArray<string>;
  readonly members?: ReadonlyArray<{ readonly alias: string; readonly role: string }>;
  readonly steps: ReadonlyArray<DeclarativeFixtureStep>;
  readonly checks: ReadonlyArray<DeclarativeFixtureCheck>;
}

export interface ValidatedFixturePlan {
  readonly planSha256: string;
  readonly setupKey: string;
  readonly requiredRoles: ReadonlyArray<string>;
  readonly normalizedPaths: ReadonlyArray<string>;
  readonly stepCount: number;
  readonly checkCount: number;
  readonly plan: DeclarativeSeedPlan;
}

export class FixtureValidationError extends Schema.TaggedError<FixtureValidationError>()(
  "FixtureValidationError",
  {
    where: Schema.String,
    reason: Schema.Literals([
      "invalid_schema",
      "executable_code_forbidden",
      "unsafe_path",
      "disallowed_operation",
      "missing_account_role",
      "invalid_reference",
      "size_limit",
    ]),
    message: Schema.String,
  },
) {}

const NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;
const FIELD_RE = /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*$/;
const PLACEHOLDER_RE = /^\{([a-z][a-z0-9_]{0,31})\}$/;
const LITERAL_SEG_RE = /^[A-Za-z0-9_.-]+$/;
const MEMBER_ACTOR_RE = /^(?:primary|other:[1-9])$/;

const FORBIDDEN_CODE_KEYS = new Set([
  "code",
  "script",
  "exec",
  "eval",
  "source",
  "inlineCode",
  "inlineScript",
  "handler",
  "function",
  "command",
  "shell",
  "sql",
]);

const FORBIDDEN_CODE_PATTERNS: ReadonlyArray<RegExp> = [
  /\beval\s*\(/i,
  /\bnew\s+Function\s*\(/i,
  /\brequire\s*\(/i,
  /\bimport\s*\(/i,
  /\bprocess\.env\b/i,
  /\bchild_process\b/i,
  /\$\{[^}]+\}/,
  /^\s*#!\/bin\//m,
  /\bfunction\s*\(/,
  /=>\s*\{/,
];

const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
  /\b(?:sk|pk|ghp|gho|ghu|ghs|glpat|xoxb|xoxp|AKIA)[-_A-Za-z0-9]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /((?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\s*[:=]\s*["']?)[^\s"',;}{]+/gi,
  /([a-z]+:\/\/[^:/\s]+:)[^@\s]+(@)/gi,
];

/** Redacts credentials, tokens, JWTs, and passwords from fixture errors and logs. */
export const redactFixtureSecrets = (input: string): string => {
  let out = String(input ?? "");
  for (const rx of SECRET_PATTERNS) {
    out = out.replace(rx, (...args) => {
      // Preserve key prefix for key=value or URL userinfo patterns
      if (
        args.length >= 4 &&
        typeof args[1] === "string" &&
        typeof args[2] === "string" &&
        args[2] === "@"
      ) {
        return `${args[1]}[REDACTED]@`;
      }
      if (args.length >= 3 && typeof args[1] === "string" && /[:=]/.test(args[1])) {
        return `${args[1]}[REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  return out;
};

/** Normalizes a template path like `/wines/{wine_id}/notes/` to `wines/{}/notes`. */
const normalizeFixtureTemplate = (rawPath: string): string => {
  let s = rawPath.replace(/\{[a-z][a-z0-9_]*\}/g, "{}");
  if (s.startsWith("/")) s = s.slice(1);
  if (s.endsWith("/")) s = s.slice(0, -1);
  return s.toLowerCase();
};

const fail = (
  where: string,
  reason: FixtureValidationError["reason"],
  message: string,
): FixtureValidationError =>
  new FixtureValidationError({
    where,
    reason,
    message: redactFixtureSecrets(`${where}: ${message}`),
  });

const checkNoExecutableCode = (
  value: unknown,
  where: string,
  depth = 0,
): FixtureValidationError | null => {
  if (depth > 32) {
    return fail(where, "size_limit", "plan nesting depth exceeds limit (32)");
  }
  if (typeof value === "string") {
    for (const pattern of FORBIDDEN_CODE_PATTERNS) {
      if (pattern.test(value)) {
        return fail(
          where,
          "executable_code_forbidden",
          "declarative seed plans must never contain executable code or template expressions",
        );
      }
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const err = checkNoExecutableCode(value[i], `${where}[${i}]`, depth + 1);
      if (err !== null) return err;
    }
    return null;
  }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_CODE_KEYS.has(k)) {
        return fail(
          where,
          "executable_code_forbidden",
          `forbidden executable key "${k}" is not allowed in declarative fixture plans`,
        );
      }
      const err = checkNoExecutableCode(v, `${where}.${k}`, depth + 1);
      if (err !== null) return err;
    }
  }
  return null;
};

const parseToken = (
  value: unknown,
):
  | { readonly kind: "ref"; readonly name: unknown }
  | { readonly kind: "date"; readonly days: unknown }
  | null => {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 1) {
      const [k, v] = entries[0]!;
      if (k === "$ref") return { kind: "ref", name: v };
      if (k === "$date") return { kind: "date", days: v };
    }
  }
  return null;
};

const validateDeclarativeValue = (
  value: unknown,
  where: string,
  savedRefs: ReadonlySet<string>,
  inBody: boolean,
): FixtureValidationError | null => {
  const token = parseToken(value);
  if (token !== null) {
    if (token.kind === "ref") {
      if (typeof token.name !== "string" || !savedRefs.has(token.name)) {
        return fail(
          where,
          "invalid_reference",
          `$ref references a value that no earlier step saved`,
        );
      }
      return null;
    }
    if (
      typeof token.days !== "number" ||
      !Number.isInteger(token.days) ||
      Math.abs(token.days) > MAX_FIXTURE_DAYS
    ) {
      return fail(
        where,
        "invalid_schema",
        `$date must be an integer number of days in [-${MAX_FIXTURE_DAYS}, ${MAX_FIXTURE_DAYS}]`,
      );
    }
    return null;
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const err = validateDeclarativeValue(value[i], `${where}[${i}]`, savedRefs, inBody);
      if (err !== null) return err;
    }
    return null;
  }

  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k.startsWith("$")) {
        return fail(
          where,
          "invalid_schema",
          `object key starting with "$" must be "$ref" or "$date" alone`,
        );
      }
      const err = validateDeclarativeValue(v, `${where}.${k}`, savedRefs, inBody);
      if (err !== null) return err;
    }
    return null;
  }

  if (typeof value === "string") {
    if (inBody && (value.includes("@") || value.includes("://"))) {
      return fail(
        where,
        "invalid_schema",
        "body string literals must not contain email addresses or URLs",
      );
    }
    return null;
  }

  if (
    value === null ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return null;
  }

  return fail(where, "invalid_schema", "value must be a finite JSON literal, $ref, or $date");
};

const validatePathTemplate = (
  rawPath: unknown,
  where: string,
  deniedSegments: ReadonlySet<string>,
):
  | { readonly placeholders: ReadonlyArray<string>; readonly normalized: string }
  | FixtureValidationError => {
  if (
    typeof rawPath !== "string" ||
    !rawPath.startsWith("/") ||
    rawPath.length > MAX_FIXTURE_PATH_CHARS ||
    rawPath.includes("\\") ||
    rawPath.includes("?") ||
    rawPath.includes("#")
  ) {
    return fail(
      where,
      "unsafe_path",
      "path must be a clean template starting with / without backslashes, query strings, or fragments",
    );
  }

  let segs = rawPath.slice(1).split("/");
  if (segs.length > 1 && segs[segs.length - 1] === "") {
    segs = segs.slice(0, -1);
  }
  if (segs.length === 0 || segs.some((s) => s.length === 0)) {
    return fail(where, "unsafe_path", "path must not contain empty segments");
  }

  const placeholders: Array<string> = [];
  const seenPlaceholders = new Set<string>();
  for (const seg of segs) {
    if (seg === "." || seg === ".." || /^\.+$/.test(seg)) {
      return fail(where, "unsafe_path", "path traversal segments (. or ..) are forbidden");
    }
    const pm = PLACEHOLDER_RE.exec(seg);
    if (pm !== null) {
      const name = pm[1]!;
      if (seenPlaceholders.has(name)) {
        return fail(where, "unsafe_path", `duplicate placeholder "{${name}}"`);
      }
      seenPlaceholders.add(name);
      placeholders.push(name);
      continue;
    }
    if (!LITERAL_SEG_RE.test(seg)) {
      return fail(where, "unsafe_path", `disallowed path segment "${seg}"`);
    }
    if (deniedSegments.has(seg.toLowerCase())) {
      return fail(where, "unsafe_path", `path segment "${seg}" is denied by fixture policy`);
    }
  }

  return { placeholders, normalized: normalizeFixtureTemplate(rawPath) };
};

const checkMethodAllowed = (
  method: FixtureHttpMethod,
  normalized: string,
  isCheck: boolean,
  where: string,
  policy: FixtureProviderPolicy,
): FixtureValidationError | null => {
  const firstSeg = normalized.split("/", 1)[0] ?? "";
  const allowedReads = new Set(policy.allowedReadPrefixes.map((p) => p.toLowerCase()));
  const allowedPostReads = new Set(
    (policy.allowedPostReadTemplates ?? []).map((t) => normalizeFixtureTemplate(t)),
  );

  if (method === "GET") {
    if (!allowedReads.has(firstSeg)) {
      return fail(
        where,
        "disallowed_operation",
        `GET /${normalized} is not in allowedReadPrefixes`,
      );
    }
    return null;
  }

  if (method === "POST" && allowedPostReads.has(normalized)) {
    return null;
  }

  if (isCheck) {
    return fail(where, "disallowed_operation", "checks may only use read-only operations");
  }

  const allowedWrite = policy.allowedWriteTemplates.some(
    (w) => w.method === method && normalizeFixtureTemplate(w.template) === normalized,
  );
  if (!allowedWrite) {
    return fail(
      where,
      "disallowed_operation",
      `${method} /${normalized} is not in allowedWriteTemplates`,
    );
  }
  return null;
};

/**
 * Pure static validator for declarative fixture seed plans.
 */
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isFixtureValidationError = Schema.is(FixtureValidationError);

const validateRequest = (
  request: Record<string, unknown>,
  placeholders: ReadonlyArray<string>,
  where: string,
  savedRefs: ReadonlySet<string>,
  deniedSegments: ReadonlySet<string>,
): FixtureValidationError | null => {
  const params = request.params === undefined ? {} : request.params;
  if (
    typeof params !== "object" ||
    !params ||
    Array.isArray(params) ||
    Object.keys(params).length !== placeholders.length
  ) {
    return fail(where, "invalid_schema", "Provide exactly one parameter per path placeholder.");
  }
  for (const name of placeholders) {
    if (!Object.hasOwn(params, name))
      return fail(where, "invalid_schema", `Missing path parameter ${name}.`);
    const value = (params as Record<string, unknown>)[name];
    if (parseToken(value)?.kind === "ref") {
      const error = validateDeclarativeValue(value, where, savedRefs, false);
      if (error) return error;
    } else if (
      !Number.isSafeInteger(value) &&
      (typeof value !== "string" ||
        !LITERAL_SEG_RE.test(value) ||
        /^\.+$/.test(value) ||
        deniedSegments.has(value.toLowerCase()))
    ) {
      return fail(where, "unsafe_path", "Each path parameter must identify one permitted segment.");
    }
  }
  if (request.query !== undefined) {
    const error = validateDeclarativeValue(request.query, `${where}.query`, savedRefs, false);
    if (error) return error;
  }
  if (request.body === undefined) return null;
  if (Buffer.byteLength(encodeUnknownJson(request.body), "utf8") > MAX_FIXTURE_BODY_BYTES) {
    return fail(where, "size_limit", `body exceeds ${MAX_FIXTURE_BODY_BYTES} bytes`);
  }
  return validateDeclarativeValue(request.body, `${where}.body`, savedRefs, true);
};

const validateDeclarativeSeedPlan = Effect.fn("DeclarativeFixtureService.validateSeedPlan")(
  function* (rawPlan: unknown, policy: FixtureProviderPolicy) {
    if (rawPlan === null || typeof rawPlan !== "object" || Array.isArray(rawPlan)) {
      return yield* fail("plan", "invalid_schema", "seed plan must be a JSON object");
    }

    const serialized = encodeUnknownJson(rawPlan);
    if (Buffer.byteLength(serialized, "utf8") > MAX_FIXTURE_PLAN_BYTES) {
      return yield* fail(
        "plan",
        "size_limit",
        `seed plan exceeds maximum size of ${MAX_FIXTURE_PLAN_BYTES} bytes`,
      );
    }

    const codeErr = checkNoExecutableCode(rawPlan, "plan");
    if (codeErr !== null) return yield* codeErr;

    const obj = rawPlan as Record<string, unknown>;
    if (obj.version !== FIXTURE_PLAN_VERSION) {
      return yield* fail("plan", "invalid_schema", `plan version must be ${FIXTURE_PLAN_VERSION}`);
    }
    if (
      typeof obj.setup !== "string" ||
      obj.setup.trim().length === 0 ||
      obj.setup.length > MAX_FIXTURE_SETUP_CHARS
    ) {
      return yield* fail("plan", "invalid_schema", "setup must be a non-empty bounded string");
    }
    if (!Array.isArray(obj.requiredRoles) || obj.requiredRoles.length === 0) {
      return yield* fail("plan", "missing_account_role", "requiredRoles must be a non-empty array");
    }
    const availableRoles = new Set(policy.availableAccountRoles);
    const requiredRoles: Array<string> = [];
    for (const role of obj.requiredRoles) {
      if (typeof role !== "string" || role.trim().length === 0) {
        return yield* fail("plan", "missing_account_role", "every requiredRole must be a string");
      }
      if (!availableRoles.has(role)) {
        return yield* fail(
          "plan",
          "missing_account_role",
          `required account role "${role}" is not provided by the project fixture provider`,
        );
      }
      if (!requiredRoles.includes(role)) {
        requiredRoles.push(role);
      }
    }

    const members = obj.members ?? [];
    if (!Array.isArray(members) || members.length > MAX_FIXTURE_MEMBERS) {
      return yield* fail(
        "plan",
        "invalid_schema",
        `members must be an array of at most ${MAX_FIXTURE_MEMBERS} entries`,
      );
    }
    const validMemberActors = new Set<string>(["primary"]);
    for (let i = 0; i < members.length; i += 1) {
      const m = members[i];
      if (m === null || typeof m !== "object") {
        return yield* fail(`member ${i + 1}`, "invalid_schema", "member entry must be an object");
      }
      const mRec = m as Record<string, unknown>;
      if (
        typeof mRec.alias !== "string" ||
        !MEMBER_ACTOR_RE.test(mRec.alias) ||
        validMemberActors.has(mRec.alias)
      ) {
        return yield* fail(
          `member ${i + 1}`,
          "invalid_schema",
          'member alias must be "other:1".."other:9"',
        );
      }
      if (typeof mRec.role !== "string" || !availableRoles.has(mRec.role)) {
        return yield* fail(`member ${i + 1}`, "missing_account_role", "member role is unavailable");
      }
      validMemberActors.add(mRec.alias);
    }

    if (
      !Array.isArray(obj.steps) ||
      obj.steps.length === 0 ||
      obj.steps.length > MAX_FIXTURE_STEPS
    ) {
      return yield* fail(
        "plan",
        "invalid_schema",
        `steps must be a non-empty array of at most ${MAX_FIXTURE_STEPS} steps`,
      );
    }
    if (
      !Array.isArray(obj.checks) ||
      obj.checks.length === 0 ||
      obj.checks.length > MAX_FIXTURE_CHECKS
    ) {
      return yield* fail(
        "plan",
        "invalid_schema",
        `checks must be a non-empty array of at most ${MAX_FIXTURE_CHECKS} checks`,
      );
    }

    const deniedSegments = new Set(
      (policy.deniedSegments ?? DEFAULT_DENIED_PATH_SEGMENTS).map((s) => s.toLowerCase()),
    );
    const savedRefs = new Set<string>();
    const normalizedPaths: Array<string> = [];
    let totalSaves = 0;

    // Validate steps
    for (let i = 0; i < obj.steps.length; i += 1) {
      const where = `step ${i + 1}`;
      const rawStep = obj.steps[i];
      if (rawStep === null || typeof rawStep !== "object" || Array.isArray(rawStep)) {
        return yield* fail(where, "invalid_schema", "step must be an object");
      }
      const s = rawStep as Record<string, unknown>;
      if (typeof s.as !== "string" || !validMemberActors.has(s.as)) {
        return yield* fail(where, "invalid_schema", `unknown actor "${String(s.as)}"`);
      }
      if (
        typeof s.method !== "string" ||
        !(ALLOWED_FIXTURE_METHODS as ReadonlyArray<string>).includes(s.method)
      ) {
        return yield* fail(
          where,
          "disallowed_operation",
          `unsupported method "${String(s.method)}"`,
        );
      }
      const method = s.method as FixtureHttpMethod;
      const pathRes = validatePathTemplate(s.path, where, deniedSegments);
      if (isFixtureValidationError(pathRes)) return yield* pathRes;

      const allowErr = checkMethodAllowed(method, pathRes.normalized, false, where, policy);
      if (allowErr !== null) return yield* allowErr;
      normalizedPaths.push(pathRes.normalized);

      const requestError = validateRequest(
        s,
        pathRes.placeholders,
        where,
        savedRefs,
        deniedSegments,
      );
      if (requestError) return yield* requestError;

      if (s.save !== undefined) {
        if (!Array.isArray(s.save)) {
          return yield* fail(where, "invalid_schema", "save must be an array");
        }
        for (const saveItem of s.save) {
          totalSaves += 1;
          if (totalSaves > MAX_FIXTURE_SAVES) {
            return yield* fail(where, "size_limit", `exceeded maximum ${MAX_FIXTURE_SAVES} saves`);
          }
          if (saveItem === null || typeof saveItem !== "object") {
            return yield* fail(where, "invalid_schema", "save entry must be an object");
          }
          const si = saveItem as Record<string, unknown>;
          if (typeof si.field !== "string" || !FIELD_RE.test(si.field)) {
            return yield* fail(
              where,
              "invalid_schema",
              "save.field must be a valid dotted field path",
            );
          }
          if (typeof si.as !== "string" || !NAME_RE.test(si.as)) {
            return yield* fail(where, "invalid_schema", "save.as must be a lowercase identifier");
          }
          if (si.type !== "int" && si.type !== "str" && si.type !== "bool") {
            return yield* fail(
              where,
              "invalid_schema",
              'save.type must be "int", "str", or "bool"',
            );
          }
          if (savedRefs.has(si.as))
            return yield* fail(where, "invalid_reference", "Save names must be unique.");
          savedRefs.add(si.as);
        }
      }
    }

    // Validate checks (read-only!)
    for (let i = 0; i < obj.checks.length; i += 1) {
      const where = `check ${i + 1}`;
      const rawCheck = obj.checks[i];
      if (rawCheck === null || typeof rawCheck !== "object" || Array.isArray(rawCheck)) {
        return yield* fail(where, "invalid_schema", "check must be an object");
      }
      const c = rawCheck as Record<string, unknown>;
      if (typeof c.as !== "string" || !validMemberActors.has(c.as)) {
        return yield* fail(where, "invalid_schema", `unknown actor "${String(c.as)}"`);
      }
      if (c.method !== "GET" && c.method !== "POST") {
        return yield* fail(
          where,
          "disallowed_operation",
          "checks may only use GET or read-only POST",
        );
      }
      const pathRes = validatePathTemplate(c.path, where, deniedSegments);
      if (isFixtureValidationError(pathRes)) return yield* pathRes;

      const allowErr = checkMethodAllowed(c.method, pathRes.normalized, true, where, policy);
      if (allowErr !== null) return yield* allowErr;
      normalizedPaths.push(pathRes.normalized);

      const requestError = validateRequest(
        c,
        pathRes.placeholders,
        where,
        savedRefs,
        deniedSegments,
      );
      if (requestError) return yield* requestError;
      if (c.eq !== undefined) {
        const eqErr = validateDeclarativeValue(c.eq, `${where}.eq`, savedRefs, false);
        if (eqErr !== null) return yield* eqErr;
      }
    }

    const plan = rawPlan as DeclarativeSeedPlan;
    const planSha256 = NodeCrypto.createHash("sha256").update(serialized).digest("hex");
    const setupKey = NodeCrypto.createHash("sha256")
      .update(plan.setup.trim().replace(/\s+/g, " ").toLowerCase())
      .digest("hex");

    return {
      planSha256,
      setupKey,
      requiredRoles,
      normalizedPaths: Array.from(new Set(normalizedPaths)),
      stepCount: plan.steps.length,
      checkCount: plan.checks.length,
      plan,
    } satisfies ValidatedFixturePlan;
  },
);

export class DeclarativeFixtureService extends Context.Service<
  DeclarativeFixtureService,
  {
    readonly validateSeedPlan: (
      rawPlan: unknown,
      policy: FixtureProviderPolicy,
    ) => Effect.Effect<ValidatedFixturePlan, FixtureValidationError>;
    readonly redactSecrets: (text: string) => string;
  }
>()("t3/factory/ideation/DeclarativeFixtureService") {}

export const layer: Layer.Layer<DeclarativeFixtureService> = Layer.succeed(
  DeclarativeFixtureService,
  DeclarativeFixtureService.of({
    validateSeedPlan: validateDeclarativeSeedPlan,
    redactSecrets: redactFixtureSecrets,
  }),
);

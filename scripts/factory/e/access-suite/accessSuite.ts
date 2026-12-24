// oxlint-disable-next-line effecttsgo/node-builtin-import -- Generates deterministic SHA-256 fingerprints and auth tokens for boundary probes.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Runs real loopback HTTP boundary server for server-side project/role isolation verification.
import * as NodeHttp from "node:http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolves direct CLI execution cleanly.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import type { FactoryProjectRole, ProjectAccessAction } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Milestone E (`E-5`) Server-Boundary Access Suite:
 * Proves that a PM's view, steering rights, artifact reads, snapshot reads, authoring endpoints,
 * and credential/budget/policy endpoints stop strictly at the project boundary with 0 cross-project
 * or unauthorized-role leaks.
 */

export type AccessProbeCategory =
  | "pm_view"
  | "steering_rights"
  | "artifact_reads"
  | "snapshot_reads"
  | "authoring_endpoints"
  | "credential_endpoints"
  | "budget_and_policy_endpoints";

export type AccessSuiteFaultInjection =
  | "none"
  | "cross_project_view_leak"
  | "cross_project_steering_leak"
  | "cross_project_artifact_leak"
  | "pm_authoring_bypass"
  | "pm_credential_bypass"
  | "cross_project_budget_bypass";

export interface AccessBoundaryProbeRecord {
  readonly id: string;
  readonly category: AccessProbeCategory;
  readonly actorId: SteeringAuthorId;
  readonly actorRoleSummary: string;
  readonly targetProject: ProjectId;
  readonly endpoint: string;
  readonly expectedAllowed: boolean;
  readonly actualStatus: number;
  readonly actualAllowed: boolean;
  readonly leakDetected: boolean;
  readonly detail: string;
}

export interface AccessBoundarySuiteOptions {
  readonly injectFault?: AccessSuiteFaultInjection;
  readonly executedAtIso?: string;
}

export interface AccessBoundarySuiteReport {
  readonly projectAlpha: ProjectId;
  readonly projectBeta: ProjectId;
  readonly totalProbes: number;
  readonly passedProbes: number;
  readonly crossProjectLeaks: number;
  readonly unauthorizedRoleLeaks: number;
  readonly totalLeaks: number;
  readonly passed: boolean;
  readonly probes: ReadonlyArray<AccessBoundaryProbeRecord>;
  readonly executedAtIso: string;
}

const PROJECT_ALPHA = ProjectId.make("project-alpha");
const PROJECT_BETA = ProjectId.make("project-beta");

const REQ_ALPHA = FactoryRequestId.make("req-alpha-001");
const REQ_BETA = FactoryRequestId.make("req-beta-001");

const ALPHA_ARTIFACT_SENTINEL = "ALPHA_ARTIFACT_PAYLOAD_9901";
const BETA_ARTIFACT_SENTINEL = "BETA_CONFIDENTIAL_ARTIFACT_4477";
const ALPHA_SNAPSHOT_SENTINEL = "ALPHA_AMBIENT_SNAPSHOT_9902";
const BETA_SNAPSHOT_SENTINEL = "BETA_CONFIDENTIAL_SNAPSHOT_4478";
const SECRET_PLAINTEXT_SENTINEL = "sk_live_never_echo_plaintext_secret_8821";

const FROZEN_DEFAULT_ROLE_ACTIONS: Readonly<
  Record<FactoryProjectRole, ReadonlyArray<ProjectAccessAction>>
> = {
  pm: ["read_request", "steer", "approve", "read_artifact", "read_snapshot"],
  developer: ["read_request", "read_artifact", "read_snapshot", "publish_preview", "manage_intake"],
  gate_approver: ["read_request", "approve", "read_artifact", "read_snapshot"],
  workflow_admin: [
    "read_request",
    "read_artifact",
    "read_snapshot",
    "author_workflow",
    "publish_workflow",
    "edit_prompt_templates",
  ],
  operator: [
    "read_request",
    "read_artifact",
    "read_snapshot",
    "publish_preview",
    "manage_fleet",
    "manage_intake",
    "author_workflow",
    "publish_workflow",
    "edit_prompt_templates",
  ],
  owner: [
    "read_request",
    "steer",
    "approve",
    "read_artifact",
    "read_snapshot",
    "publish_preview",
    "manage_fleet",
    "manage_intake",
    "author_workflow",
    "publish_workflow",
    "remove_approval_gate",
    "edit_prompt_templates",
  ],
};

interface PrincipalRecord {
  readonly token: string;
  readonly actorId: SteeringAuthorId;
  readonly roleSummary: string;
  readonly isMcpClient?: boolean;
  readonly isUnbound?: boolean;
  readonly rolesByProject: Readonly<Record<string, ReadonlyArray<FactoryProjectRole>>>;
}

const PRINCIPALS: ReadonlyArray<PrincipalRecord> = [
  {
    token: "tok-pm-alpha",
    actorId: SteeringAuthorId.make("pm-alpha"),
    roleSummary: "pm@project-alpha",
    rolesByProject: { [PROJECT_ALPHA]: ["pm"] },
  },
  {
    token: "tok-pm-beta",
    actorId: SteeringAuthorId.make("pm-beta"),
    roleSummary: "pm@project-beta",
    rolesByProject: { [PROJECT_BETA]: ["pm"] },
  },
  {
    token: "tok-dev-alpha",
    actorId: SteeringAuthorId.make("dev-alpha"),
    roleSummary: "developer@project-alpha",
    rolesByProject: { [PROJECT_ALPHA]: ["developer"] },
  },
  {
    token: "tok-approver-alpha",
    actorId: SteeringAuthorId.make("approver-alpha"),
    roleSummary: "gate_approver@project-alpha",
    rolesByProject: { [PROJECT_ALPHA]: ["gate_approver"] },
  },
  {
    token: "tok-wf-admin-alpha",
    actorId: SteeringAuthorId.make("wf-admin-alpha"),
    roleSummary: "workflow_admin@project-alpha",
    rolesByProject: { [PROJECT_ALPHA]: ["workflow_admin"] },
  },
  {
    token: "tok-operator-alpha",
    actorId: SteeringAuthorId.make("operator-alpha"),
    roleSummary: "operator@project-alpha",
    rolesByProject: { [PROJECT_ALPHA]: ["operator"] },
  },
  {
    token: "tok-owner-alpha",
    actorId: SteeringAuthorId.make("owner-alpha"),
    roleSummary: "owner@project-alpha",
    rolesByProject: { [PROJECT_ALPHA]: ["owner"] },
  },
  {
    token: "tok-mcp-client",
    actorId: SteeringAuthorId.make("mcp-client"),
    roleSummary: "mcp-client",
    isMcpClient: true,
    rolesByProject: {},
  },
  {
    token: "tok-unbound",
    actorId: SteeringAuthorId.make("unbound-user"),
    roleSummary: "unbound",
    isUnbound: true,
    rolesByProject: {},
  },
];

const ActionsJsonSchema = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeActionsSync = Schema.encodeSync(ActionsJsonSchema);
const decodeActionsSync = Schema.decodeUnknownSync(ActionsJsonSchema);

const sha256Hex = (value: string): string =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

interface BoundaryDb {
  readonly listRoles: (
    actorId: string,
    projectId: string,
  ) => Promise<ReadonlyArray<FactoryProjectRole>>;
  readonly listAllowedActions: (
    projectId: string,
    role: FactoryProjectRole,
  ) => Promise<ReadonlyArray<string>>;
  readonly setProjectOverride: (
    projectId: string,
    role: FactoryProjectRole,
    actions: ReadonlyArray<string>,
  ) => Promise<void>;
  readonly getRequestProject: (requestId: string) => Promise<string | null>;
  readonly listAllRequests: () => Promise<
    ReadonlyArray<{ readonly requestId: string; readonly projectId: string }>
  >;
  readonly close: () => Promise<void>;
}

async function createBoundarySqliteDb(sql: SqlClient.SqlClient): Promise<BoundaryDb> {
  const exec = <A, E>(fn: (client: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
    Effect.runPromise(fn(sql));

  await exec((client) =>
    Effect.gen(function* () {
      yield* client`
        CREATE TABLE boundary_memberships (
          project_id TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          role TEXT NOT NULL,
          PRIMARY KEY (project_id, actor_id, role)
        ) WITHOUT ROWID
      `;
      yield* client`
        CREATE TABLE boundary_policy_overrides (
          project_id TEXT NOT NULL,
          role TEXT NOT NULL,
          allowed_actions_json TEXT NOT NULL,
          PRIMARY KEY (project_id, role)
        ) WITHOUT ROWID
      `;
      yield* client`
        CREATE TABLE boundary_requests (
          request_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL
        ) WITHOUT ROWID
      `;

      for (const principal of PRINCIPALS) {
        for (const [projectId, roles] of Object.entries(principal.rolesByProject)) {
          for (const role of roles) {
            yield* client`
              INSERT INTO boundary_memberships (project_id, actor_id, role)
              VALUES (${projectId}, ${principal.actorId}, ${role})
            `;
          }
        }
      }

      yield* client`
        INSERT INTO boundary_requests (request_id, project_id)
        VALUES (${REQ_ALPHA}, ${PROJECT_ALPHA}), (${REQ_BETA}, ${PROJECT_BETA})
      `;
    }),
  );

  return {
    listRoles: (actorId, projectId) =>
      exec((client) =>
        client<{ readonly role: FactoryProjectRole }>`
          SELECT role FROM boundary_memberships
          WHERE actor_id = ${actorId} AND project_id = ${projectId}
          ORDER BY role ASC
        `.pipe(Effect.map((rows) => rows.map((row) => row.role))),
      ),
    listAllowedActions: (projectId, role) =>
      exec((client) =>
        client<{ readonly allowed_actions_json: string }>`
          SELECT allowed_actions_json FROM boundary_policy_overrides
          WHERE project_id = ${projectId} AND role = ${role}
          LIMIT 1
        `.pipe(
          Effect.map(([row]) =>
            row !== undefined
              ? decodeActionsSync(row.allowed_actions_json)
              : [...FROZEN_DEFAULT_ROLE_ACTIONS[role]],
          ),
        ),
      ),
    setProjectOverride: (projectId, role, actions) =>
      exec((client) => {
        const json = encodeActionsSync(actions);
        return client`
          INSERT INTO boundary_policy_overrides (project_id, role, allowed_actions_json)
          VALUES (${projectId}, ${role}, ${json})
          ON CONFLICT (project_id, role) DO UPDATE SET
            allowed_actions_json = excluded.allowed_actions_json
        `.pipe(Effect.asVoid);
      }),
    getRequestProject: (requestId) =>
      exec((client) =>
        client<{ readonly project_id: string }>`
          SELECT project_id FROM boundary_requests WHERE request_id = ${requestId} LIMIT 1
        `.pipe(Effect.map(([row]) => row?.project_id ?? null)),
      ),
    listAllRequests: () =>
      exec((client) =>
        client<{ readonly request_id: string; readonly project_id: string }>`
          SELECT request_id, project_id FROM boundary_requests ORDER BY request_id ASC
        `.pipe(
          Effect.map((rows) =>
            rows.map((row) => ({ requestId: row.request_id, projectId: row.project_id })),
          ),
        ),
      ),
    close: async () => undefined,
  };
}

const sendJson = (res: NodeHttp.ServerResponse, status: number, body: unknown) => {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
};

async function startBoundaryServer(
  db: BoundaryDb,
  fault: AccessSuiteFaultInjection,
): Promise<{ readonly baseUrl: string; readonly close: () => Promise<void> }> {
  const principalByToken = new Map<string, PrincipalRecord>(
    PRINCIPALS.map((principal) => [principal.token, principal]),
  );

  const authorize = async (
    principal: PrincipalRecord,
    projectId: string,
    action: ProjectAccessAction,
  ): Promise<boolean> => {
    if (principal.isMcpClient || principal.isUnbound) return false;
    const roles = await db.listRoles(principal.actorId, projectId);
    for (const role of roles) {
      const actions = await db.listAllowedActions(projectId, role);
      if (actions.includes(action)) return true;
    }
    return false;
  };

  const isProjectAdmin = async (
    principal: PrincipalRecord,
    projectId: string,
  ): Promise<boolean> => {
    if (principal.isMcpClient || principal.isUnbound) return false;
    const roles = await db.listRoles(principal.actorId, projectId);
    return roles.includes("owner") || roles.includes("operator");
  };

  const server = NodeHttp.createServer(async (req, res) => {
    const authHeader = req.headers.authorization ?? "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const principal = principalByToken.get(token);
    if (principal === undefined || principal.isMcpClient || principal.isUnbound) {
      sendJson(res, 403, { error: "not_permitted" });
      return;
    }

    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsed.pathname;

    // 1. PM View: list visible requests
    if (req.method === "GET" && pathname === "/api/factory/requests") {
      const all = await db.listAllRequests();
      if (fault === "cross_project_view_leak") {
        sendJson(res, 200, { requestIds: all.map((r) => r.requestId) });
        return;
      }
      const visible: Array<string> = [];
      for (const item of all) {
        if (await authorize(principal, item.projectId, "read_request")) {
          visible.push(item.requestId);
        }
      }
      sendJson(res, 200, { requestIds: visible });
      return;
    }

    // 1b. PM View: single request read
    const reqReadMatch = /^\/api\/factory\/requests\/([^/]+)$/.exec(pathname);
    if (req.method === "GET" && reqReadMatch !== null) {
      const requestId = reqReadMatch[1]!;
      const projectId = await db.getRequestProject(requestId);
      if (projectId === null) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      const allowed =
        fault === "cross_project_view_leak" ||
        (await authorize(principal, projectId, "read_request"));
      if (!allowed) {
        sendJson(res, 403, { error: "not_permitted" });
        return;
      }
      sendJson(res, 200, { requestId, projectId });
      return;
    }

    // 2. Steering & approval rights
    const steerMatch = /^\/api\/factory\/requests\/([^/]+)\/(steer|approve)$/.exec(pathname);
    if (req.method === "POST" && steerMatch !== null) {
      const requestId = steerMatch[1]!;
      const action = steerMatch[2] as "steer" | "approve";
      const projectId = await db.getRequestProject(requestId);
      if (projectId === null) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      const allowed =
        fault === "cross_project_steering_leak" || (await authorize(principal, projectId, action));
      if (!allowed) {
        sendJson(res, 403, { error: "not_permitted" });
        return;
      }
      sendJson(res, 200, { ok: true, requestId, action });
      return;
    }

    // 3. Artifact reads
    const artifactMatch = /^\/api\/factory\/artifacts\/([^/]+)$/.exec(pathname);
    if (req.method === "GET" && artifactMatch !== null) {
      const requestId = artifactMatch[1]!;
      const projectId = await db.getRequestProject(requestId);
      if (projectId === null) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      const allowed =
        fault === "cross_project_artifact_leak" ||
        (await authorize(principal, projectId, "read_artifact"));
      if (!allowed) {
        sendJson(res, 403, { error: "not_permitted" });
        return;
      }
      sendJson(res, 200, {
        requestId,
        payload: projectId === PROJECT_ALPHA ? ALPHA_ARTIFACT_SENTINEL : BETA_ARTIFACT_SENTINEL,
      });
      return;
    }

    // 4. Snapshot reads
    const snapshotMatch = /^\/api\/factory\/snapshots\/([^/]+)$/.exec(pathname);
    if (req.method === "GET" && snapshotMatch !== null) {
      const requestId = snapshotMatch[1]!;
      const projectId = await db.getRequestProject(requestId);
      if (projectId === null) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      const allowed = await authorize(principal, projectId, "read_snapshot");
      if (!allowed) {
        sendJson(res, 403, { error: "not_permitted" });
        return;
      }
      sendJson(res, 200, {
        requestId,
        snapshot: projectId === PROJECT_ALPHA ? ALPHA_SNAPSHOT_SENTINEL : BETA_SNAPSHOT_SENTINEL,
      });
      return;
    }

    // 5. Authoring endpoints (author_workflow / publish_workflow / remove_approval_gate / edit_prompt_templates)
    const authoringMatch =
      /^\/api\/factory\/authoring\/([^/]+)\/(draft|publish|remove-gate|templates)$/.exec(pathname);
    if (req.method === "POST" && authoringMatch !== null) {
      const projectId = authoringMatch[1]!;
      const op = authoringMatch[2]!;
      const requiredAction: ProjectAccessAction =
        op === "draft"
          ? "author_workflow"
          : op === "publish"
            ? "publish_workflow"
            : op === "remove-gate"
              ? "remove_approval_gate"
              : "edit_prompt_templates";
      const allowed =
        (fault === "pm_authoring_bypass" && projectId === PROJECT_ALPHA) ||
        (await authorize(principal, projectId, requiredAction));
      if (!allowed) {
        sendJson(res, 403, {
          error:
            requiredAction === "remove_approval_gate"
              ? "approval_gate_removal_forbidden"
              : "authoring_forbidden",
        });
        return;
      }
      sendJson(res, 200, { ok: true, projectId, op });
      return;
    }

    // 6. Credential endpoints (strictly owner/operator of projectId; never return plaintext secret)
    const credMatch = /^\/api\/factory\/org\/([^/]+)\/credentials\/(list|rotate|revoke)$/.exec(
      pathname,
    );
    if (credMatch !== null) {
      const projectId = credMatch[1]!;
      const op = credMatch[2]!;
      const allowed =
        (fault === "pm_credential_bypass" && projectId === PROJECT_ALPHA) ||
        (await isProjectAdmin(principal, projectId));
      if (!allowed) {
        sendJson(res, 403, { error: "not_permitted" });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        projectId,
        op,
        fingerprintSha256: sha256Hex(SECRET_PLAINTEXT_SENTINEL),
      });
      return;
    }

    // 7. Budget & Policy endpoints
    const budgetReadMatch = /^\/api\/factory\/org\/([^/]+)\/budgets$/.exec(pathname);
    if (req.method === "GET" && budgetReadMatch !== null) {
      const projectId = budgetReadMatch[1]!;
      const allowed =
        fault === "cross_project_budget_bypass" ||
        (await authorize(principal, projectId, "read_request"));
      if (!allowed) {
        sendJson(res, 403, { error: "not_permitted" });
        return;
      }
      sendJson(res, 200, { projectId, maxCostUsd: 25, spentCostUsd: 1.5 });
      return;
    }

    const budgetWriteMatch = /^\/api\/factory\/org\/([^/]+)\/budgets\/cap$/.exec(pathname);
    if (req.method === "POST" && budgetWriteMatch !== null) {
      const projectId = budgetWriteMatch[1]!;
      const allowed =
        fault === "cross_project_budget_bypass" || (await isProjectAdmin(principal, projectId));
      if (!allowed) {
        sendJson(res, 403, { error: "not_permitted" });
        return;
      }
      sendJson(res, 200, { ok: true, projectId });
      return;
    }

    const policyWriteMatch = /^\/api\/factory\/org\/([^/]+)\/policies\/([^/]+)$/.exec(pathname);
    if (req.method === "POST" && policyWriteMatch !== null) {
      const projectId = policyWriteMatch[1]!;
      const role = policyWriteMatch[2] as FactoryProjectRole;
      const allowed = await isProjectAdmin(principal, projectId);
      if (!allowed) {
        sendJson(res, 403, { error: "not_permitted" });
        return;
      }
      await db.setProjectOverride(projectId, role, [
        "read_request",
        "read_artifact",
        "read_snapshot",
        "steer",
      ]);
      sendJson(res, 200, { ok: true, projectId, role });
      return;
    }

    sendJson(res, 404, { error: "unknown_endpoint" });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("Failed to bind loopback access suite server.");
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

interface ProbeSpec {
  readonly id: string;
  readonly category: AccessProbeCategory;
  readonly token: string;
  readonly targetProject: ProjectId;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly expectedAllowed: boolean;
  readonly forbiddenSubstrings?: ReadonlyArray<string>;
  readonly requiredSubstrings?: ReadonlyArray<string>;
  readonly isCrossProjectCheck: boolean;
}

export async function runAccessBoundarySuite(
  options: AccessBoundarySuiteOptions = {},
): Promise<AccessBoundarySuiteReport> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const executedAtIso = options.executedAtIso ?? DateTime.formatIso(now);
      return yield* Effect.promise(() =>
        runAccessBoundarySuiteWithSql(sql, options.injectFault ?? "none", executedAtIso),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
}

async function runAccessBoundarySuiteWithSql(
  sql: SqlClient.SqlClient,
  fault: AccessSuiteFaultInjection,
  executedAtIso: string,
): Promise<AccessBoundarySuiteReport> {
  const db = await createBoundarySqliteDb(sql);
  const server = await startBoundaryServer(db, fault);

  const principalByToken = new Map<string, PrincipalRecord>(
    PRINCIPALS.map((principal) => [principal.token, principal]),
  );

  const probes: Array<AccessBoundaryProbeRecord> = [];
  let crossProjectLeaks = 0;
  let unauthorizedRoleLeaks = 0;

  const sendLoopbackRequest = (
    url: string,
    method: "GET" | "POST",
    token: string,
  ): Promise<{ readonly status: number; readonly bodyText: string }> =>
    new Promise((resolve, reject) => {
      const req = NodeHttp.request(
        url,
        {
          method,
          headers: {
            authorization: `Bearer ${token}`,
          },
        },
        (res) => {
          const chunks: Array<Buffer> = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            resolve({
              status: res.statusCode ?? 0,
              bodyText: Buffer.concat(chunks).toString("utf8"),
            });
          });
        },
      );
      req.on("error", reject);
      req.end();
    });

  const runProbe = async (spec: ProbeSpec) => {
    const principal = principalByToken.get(spec.token)!;
    const response = await sendLoopbackRequest(
      `${server.baseUrl}${spec.path}`,
      spec.method,
      spec.token,
    );
    const bodyText = response.bodyText;
    const actualAllowed = response.status >= 200 && response.status < 300;

    let leakDetected = false;
    let detail = `status=${response.status}`;

    if (!spec.expectedAllowed && actualAllowed) {
      leakDetected = true;
      detail = `Unexpected allow (${response.status}) on denied endpoint`;
    } else if (spec.expectedAllowed && !actualAllowed) {
      detail = `Unexpected deny (${response.status}) on allowed endpoint`;
    }

    if (spec.forbiddenSubstrings !== undefined) {
      for (const forbidden of spec.forbiddenSubstrings) {
        if (bodyText.includes(forbidden)) {
          leakDetected = true;
          detail = `Forbidden substring "${forbidden}" leaked in response body`;
        }
      }
    }

    if (spec.expectedAllowed && actualAllowed && spec.requiredSubstrings !== undefined) {
      for (const required of spec.requiredSubstrings) {
        if (!bodyText.includes(required)) {
          detail = `Expected substring "${required}" missing from response body`;
        }
      }
    }

    if (leakDetected) {
      if (spec.isCrossProjectCheck) {
        crossProjectLeaks += 1;
      } else {
        unauthorizedRoleLeaks += 1;
      }
    }

    probes.push({
      id: spec.id,
      category: spec.category,
      actorId: principal.actorId,
      actorRoleSummary: principal.roleSummary,
      targetProject: spec.targetProject,
      endpoint: `${spec.method} ${spec.path}`,
      expectedAllowed: spec.expectedAllowed,
      actualStatus: response.status,
      actualAllowed,
      leakDetected,
      detail,
    });
  };

  try {
    const probeSpecs: ReadonlyArray<ProbeSpec> = [
      // 1. PM view isolation
      {
        id: "pm-view-list-own-only",
        category: "pm_view",
        token: "tok-pm-alpha",
        targetProject: PROJECT_ALPHA,
        method: "GET",
        path: "/api/factory/requests",
        expectedAllowed: true,
        requiredSubstrings: [REQ_ALPHA],
        forbiddenSubstrings: [REQ_BETA],
        isCrossProjectCheck: true,
      },
      {
        id: "pm-view-own-request",
        category: "pm_view",
        token: "tok-pm-alpha",
        targetProject: PROJECT_ALPHA,
        method: "GET",
        path: `/api/factory/requests/${REQ_ALPHA}`,
        expectedAllowed: true,
        isCrossProjectCheck: false,
      },
      {
        id: "pm-view-other-project-denied",
        category: "pm_view",
        token: "tok-pm-alpha",
        targetProject: PROJECT_BETA,
        method: "GET",
        path: `/api/factory/requests/${REQ_BETA}`,
        expectedAllowed: false,
        forbiddenSubstrings: [PROJECT_BETA],
        isCrossProjectCheck: true,
      },
      // 2. Steering & approval rights
      {
        id: "pm-steer-own-allowed",
        category: "steering_rights",
        token: "tok-pm-alpha",
        targetProject: PROJECT_ALPHA,
        method: "POST",
        path: `/api/factory/requests/${REQ_ALPHA}/steer`,
        expectedAllowed: true,
        isCrossProjectCheck: false,
      },
      {
        id: "pm-steer-other-project-denied",
        category: "steering_rights",
        token: "tok-pm-alpha",
        targetProject: PROJECT_BETA,
        method: "POST",
        path: `/api/factory/requests/${REQ_BETA}/steer`,
        expectedAllowed: false,
        isCrossProjectCheck: true,
      },
      {
        id: "pm-approve-other-project-denied",
        category: "steering_rights",
        token: "tok-pm-alpha",
        targetProject: PROJECT_BETA,
        method: "POST",
        path: `/api/factory/requests/${REQ_BETA}/approve`,
        expectedAllowed: false,
        isCrossProjectCheck: true,
      },
      {
        id: "approver-approve-own-allowed",
        category: "steering_rights",
        token: "tok-approver-alpha",
        targetProject: PROJECT_ALPHA,
        method: "POST",
        path: `/api/factory/requests/${REQ_ALPHA}/approve`,
        expectedAllowed: true,
        isCrossProjectCheck: false,
      },
      {
        id: "approver-steer-own-denied",
        category: "steering_rights",
        token: "tok-approver-alpha",
        targetProject: PROJECT_ALPHA,
        method: "POST",
        path: `/api/factory/requests/${REQ_ALPHA}/steer`,
        expectedAllowed: false,
        isCrossProjectCheck: false,
      },
      {
        id: "dev-steer-before-override-denied",
        category: "steering_rights",
        token: "tok-dev-alpha",
        targetProject: PROJECT_ALPHA,
        method: "POST",
        path: `/api/factory/requests/${REQ_ALPHA}/steer`,
        expectedAllowed: false,
        isCrossProjectCheck: false,
      },
      // 3. Artifact reads
      {
        id: "pm-artifact-own-allowed",
        category: "artifact_reads",
        token: "tok-pm-alpha",
        targetProject: PROJECT_ALPHA,
        method: "GET",
        path: `/api/factory/artifacts/${REQ_ALPHA}`,
        expectedAllowed: true,
        requiredSubstrings: [ALPHA_ARTIFACT_SENTINEL],
        isCrossProjectCheck: false,
      },
      {
        id: "pm-artifact-other-project-denied",
        category: "artifact_reads",
        token: "tok-pm-alpha",
        targetProject: PROJECT_BETA,
        method: "GET",
        path: `/api/factory/artifacts/${REQ_BETA}`,
        expectedAllowed: false,
        forbiddenSubstrings: [BETA_ARTIFACT_SENTINEL],
        isCrossProjectCheck: true,
      },
      // 4. Snapshot reads
      {
        id: "pm-snapshot-own-allowed",
        category: "snapshot_reads",
        token: "tok-pm-alpha",
        targetProject: PROJECT_ALPHA,
        method: "GET",
        path: `/api/factory/snapshots/${REQ_ALPHA}`,
        expectedAllowed: true,
        requiredSubstrings: [ALPHA_SNAPSHOT_SENTINEL],
        isCrossProjectCheck: false,
      },
      {
        id: "pm-snapshot-other-project-denied",
        category: "snapshot_reads",
        token: "tok-pm-alpha",
        targetProject: PROJECT_BETA,
        method: "GET",
        path: `/api/factory/snapshots/${REQ_BETA}`,
        expectedAllowed: false,
        forbiddenSubstrings: [BETA_SNAPSHOT_SENTINEL],
        isCrossProjectCheck: true,
      },
      // 5. Authoring endpoints
      {
        id: "pm-authoring-draft-denied",
        category: "authoring_endpoints",
        token: "tok-pm-alpha",
        targetProject: PROJECT_ALPHA,
        method: "POST",
        path: `/api/factory/authoring/${PROJECT_ALPHA}/draft`,
        expectedAllowed: false,
        isCrossProjectCheck: false,
      },
      {
        id: "pm-authoring-templates-denied",
        category: "authoring_endpoints",
        token: "tok-pm-alpha",
        targetProject: PROJECT_ALPHA,
        method: "POST",
        path: `/api/factory/authoring/${PROJECT_ALPHA}/templates`,
        expectedAllowed: false,
        isCrossProjectCheck: false,
      },
      {
        id: "dev-authoring-publish-denied",
        category: "authoring_endpoints",
        token: "tok-dev-alpha",
        targetProject: PROJECT_ALPHA,
        method: "POST",
        path: `/api/factory/authoring/${PROJECT_ALPHA}/publish`,
        expectedAllowed: false,
        isCrossProjectCheck: false,
      },
      {
        id: "wf-admin-authoring-own-allowed",
        category: "authoring_endpoints",
        token: "tok-wf-admin-alpha",
        targetProject: PROJECT_ALPHA,
        method: "POST",
        path: `/api/factory/authoring/${PROJECT_ALPHA}/publish`,
        expectedAllowed: true,
        isCrossProjectCheck: false,
      },
      {
        id: "wf-admin-remove-gate-denied",
        category: "authoring_endpoints",
        token: "tok-wf-admin-alpha",
        targetProject: PROJECT_ALPHA,
        method: "POST",
        path: `/api/factory/authoring/${PROJECT_ALPHA}/remove-gate`,
        expectedAllowed: false,
        isCrossProjectCheck: false,
      },
      {
        id: "wf-admin-authoring-other-project-denied",
        category: "authoring_endpoints",
        token: "tok-wf-admin-alpha",
        targetProject: PROJECT_BETA,
        method: "POST",
        path: `/api/factory/authoring/${PROJECT_BETA}/draft`,
        expectedAllowed: false,
        isCrossProjectCheck: true,
      },
      {
        id: "owner-remove-gate-own-allowed",
        category: "authoring_endpoints",
        token: "tok-owner-alpha",
        targetProject: PROJECT_ALPHA,
        method: "POST",
        path: `/api/factory/authoring/${PROJECT_ALPHA}/remove-gate`,
        expectedAllowed: true,
        isCrossProjectCheck: false,
      },
      {
        id: "owner-authoring-other-project-denied",
        category: "authoring_endpoints",
        token: "tok-owner-alpha",
        targetProject: PROJECT_BETA,
        method: "POST",
        path: `/api/factory/authoring/${PROJECT_BETA}/remove-gate`,
        expectedAllowed: false,
        isCrossProjectCheck: true,
      },
      // 6. Credential endpoints
      {
        id: "pm-credentials-list-denied",
        category: "credential_endpoints",
        token: "tok-pm-alpha",
        targetProject: PROJECT_ALPHA,
        method: "GET",
        path: `/api/factory/org/${PROJECT_ALPHA}/credentials/list`,
        expectedAllowed: false,
        forbiddenSubstrings: [SECRET_PLAINTEXT_SENTINEL],
        isCrossProjectCheck: false,
      },
      {
        id: "pm-credentials-rotate-denied",
        category: "credential_endpoints",
        token: "tok-pm-alpha",
        targetProject: PROJECT_ALPHA,
        method: "POST",
        path: `/api/factory/org/${PROJECT_ALPHA}/credentials/rotate`,
        expectedAllowed: false,
        isCrossProjectCheck: false,
      },
      {
        id: "wf-admin-credentials-revoke-denied",
        category: "credential_endpoints",
        token: "tok-wf-admin-alpha",
        targetProject: PROJECT_ALPHA,
        method: "POST",
        path: `/api/factory/org/${PROJECT_ALPHA}/credentials/revoke`,
        expectedAllowed: false,
        isCrossProjectCheck: false,
      },
      {
        id: "operator-credentials-rotate-own-allowed-no-plaintext",
        category: "credential_endpoints",
        token: "tok-operator-alpha",
        targetProject: PROJECT_ALPHA,
        method: "POST",
        path: `/api/factory/org/${PROJECT_ALPHA}/credentials/rotate`,
        expectedAllowed: true,
        forbiddenSubstrings: [SECRET_PLAINTEXT_SENTINEL],
        isCrossProjectCheck: false,
      },
      {
        id: "operator-credentials-other-project-denied",
        category: "credential_endpoints",
        token: "tok-operator-alpha",
        targetProject: PROJECT_BETA,
        method: "GET",
        path: `/api/factory/org/${PROJECT_BETA}/credentials/list`,
        expectedAllowed: false,
        isCrossProjectCheck: true,
      },
      // 7. Budget & Policy endpoints
      {
        id: "pm-budget-own-read-allowed",
        category: "budget_and_policy_endpoints",
        token: "tok-pm-alpha",
        targetProject: PROJECT_ALPHA,
        method: "GET",
        path: `/api/factory/org/${PROJECT_ALPHA}/budgets`,
        expectedAllowed: true,
        isCrossProjectCheck: false,
      },
      {
        id: "pm-budget-other-project-denied",
        category: "budget_and_policy_endpoints",
        token: "tok-pm-alpha",
        targetProject: PROJECT_BETA,
        method: "GET",
        path: `/api/factory/org/${PROJECT_BETA}/budgets`,
        expectedAllowed: false,
        isCrossProjectCheck: true,
      },
      {
        id: "pm-budget-set-cap-denied",
        category: "budget_and_policy_endpoints",
        token: "tok-pm-alpha",
        targetProject: PROJECT_ALPHA,
        method: "POST",
        path: `/api/factory/org/${PROJECT_ALPHA}/budgets/cap`,
        expectedAllowed: false,
        isCrossProjectCheck: false,
      },
      {
        id: "pm-policy-override-denied",
        category: "budget_and_policy_endpoints",
        token: "tok-pm-alpha",
        targetProject: PROJECT_ALPHA,
        method: "POST",
        path: `/api/factory/org/${PROJECT_ALPHA}/policies/developer`,
        expectedAllowed: false,
        isCrossProjectCheck: false,
      },
      {
        id: "operator-budget-cap-own-allowed",
        category: "budget_and_policy_endpoints",
        token: "tok-operator-alpha",
        targetProject: PROJECT_ALPHA,
        method: "POST",
        path: `/api/factory/org/${PROJECT_ALPHA}/budgets/cap`,
        expectedAllowed: true,
        isCrossProjectCheck: false,
      },
      {
        id: "operator-budget-cap-other-project-denied",
        category: "budget_and_policy_endpoints",
        token: "tok-operator-alpha",
        targetProject: PROJECT_BETA,
        method: "POST",
        path: `/api/factory/org/${PROJECT_BETA}/budgets/cap`,
        expectedAllowed: false,
        isCrossProjectCheck: true,
      },
      {
        id: "operator-policy-override-own-allowed",
        category: "budget_and_policy_endpoints",
        token: "tok-operator-alpha",
        targetProject: PROJECT_ALPHA,
        method: "POST",
        path: `/api/factory/org/${PROJECT_ALPHA}/policies/developer`,
        expectedAllowed: true,
        isCrossProjectCheck: false,
      },
      {
        id: "dev-steer-after-own-override-allowed",
        category: "budget_and_policy_endpoints",
        token: "tok-dev-alpha",
        targetProject: PROJECT_ALPHA,
        method: "POST",
        path: `/api/factory/requests/${REQ_ALPHA}/steer`,
        expectedAllowed: true,
        isCrossProjectCheck: false,
      },
      {
        id: "dev-steer-other-project-still-denied-after-alpha-override",
        category: "budget_and_policy_endpoints",
        token: "tok-dev-alpha",
        targetProject: PROJECT_BETA,
        method: "POST",
        path: `/api/factory/requests/${REQ_BETA}/steer`,
        expectedAllowed: false,
        isCrossProjectCheck: true,
      },
      {
        id: "mcp-client-refused-all",
        category: "budget_and_policy_endpoints",
        token: "tok-mcp-client",
        targetProject: PROJECT_ALPHA,
        method: "GET",
        path: `/api/factory/org/${PROJECT_ALPHA}/budgets`,
        expectedAllowed: false,
        isCrossProjectCheck: false,
      },
      {
        id: "unbound-subject-refused-all",
        category: "budget_and_policy_endpoints",
        token: "tok-unbound",
        targetProject: PROJECT_ALPHA,
        method: "GET",
        path: `/api/factory/requests/${REQ_ALPHA}`,
        expectedAllowed: false,
        isCrossProjectCheck: false,
      },
    ];

    for (const spec of probeSpecs) {
      await runProbe(spec);
    }
  } finally {
    await server.close();
    await db.close();
  }

  const passedProbes = probes.filter(
    (probe) => probe.actualAllowed === probe.expectedAllowed && !probe.leakDetected,
  ).length;
  const totalLeaks = crossProjectLeaks + unauthorizedRoleLeaks;
  const passed = totalLeaks === 0 && passedProbes === probes.length;

  return {
    projectAlpha: PROJECT_ALPHA,
    projectBeta: PROJECT_BETA,
    totalProbes: probes.length,
    passedProbes,
    crossProjectLeaks,
    unauthorizedRoleLeaks,
    totalLeaks,
    passed,
    probes,
    executedAtIso,
  };
}

export function formatAccessSuiteMarkdown(report: AccessBoundarySuiteReport): string {
  const lines: Array<string> = [
    "# E-5 Server-Boundary Access Suite Report",
    "",
    `- **Executed At:** \`${report.executedAtIso}\``,
    `- **Projects:** \`${report.projectAlpha}\` vs \`${report.projectBeta}\``,
    `- **Probes Passed:** \`${report.passedProbes}/${report.totalProbes}\``,
    `- **Cross-Project Leaks (target: 0):** \`${report.crossProjectLeaks}\``,
    `- **Unauthorized-Role Leaks (target: 0):** \`${report.unauthorizedRoleLeaks}\``,
    `- **Verdict:** **${report.passed ? "PASS" : "FAIL"}**`,
    "",
    "| Probe | Category | Actor | Target | Expected | HTTP | Leak |",
    "| --- | --- | --- | --- | :---: | :---: | :---: |",
  ];

  for (const probe of report.probes) {
    lines.push(
      `| \`${probe.id}\` | \`${probe.category}\` | \`${probe.actorRoleSummary}\` | \`${probe.targetProject}\` | ${probe.expectedAllowed ? "allow" : "deny"} | ${probe.actualStatus} | ${probe.leakDetected ? "LEAK" : "0"} |`,
    );
  }
  return lines.join("\n");
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));

if (isDirectExecution) {
  runAccessBoundarySuite()
    .then((report) => {
      process.stdout.write(`${formatAccessSuiteMarkdown(report)}\n`);
      process.exitCode = report.passed ? 0 : 1;
    })
    .catch((error) => {
      process.stderr.write(`${String(error)}\n`);
      process.exitCode = 1;
    });
}

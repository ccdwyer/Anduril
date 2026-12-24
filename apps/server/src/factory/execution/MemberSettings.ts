import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryMemberCapChange } from "@t3tools/contracts/factoryOrg";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";

const selection = Schema.NullOr(
  Schema.Struct({
    instanceId: ProviderInstanceId,
    model: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_./:@+-]{0,199}$/)),
  }),
);
const inputSchema = Schema.Union([
  Schema.Struct({
    projectId: ProjectId,
    expectedActor: SteeringAuthorId,
    action: Schema.Literal("read"),
  }),
  Schema.Struct({
    projectId: ProjectId,
    expectedActor: SteeringAuthorId,
    action: Schema.Literals(["personal", "shared", "organization"]),
    selection,
  }),
  Schema.Struct({
    projectId: ProjectId,
    expectedActor: SteeringAuthorId,
    ...FactoryMemberCapChange.fields,
  }),
]);
const decodeInput = Schema.decodeUnknownOption(inputSchema, { onExcessProperty: "error" });
const response = (status: number, body: unknown) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: { "cache-control": "no-store" } });
const denied = () => response(403, { error: "access_denied" });

export const handleMemberSettings = Effect.fn("MemberSettings.handle")(
  function* (request: HttpServerRequest.HttpServerRequest, session: AuthenticatedSession) {
    if (!session.scopes.includes(AuthOrchestrationOperateScope)) return denied();
    if (
      request.method !== "POST" ||
      request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json"
    )
      return response(400, { error: "json_required" });
    const parsed = decodeInput(yield* request.json.pipe(Effect.orElseSucceed(() => null)));
    if (Option.isNone(parsed)) return response(400, { error: "invalid_request" });
    const input = parsed.value;
    const projectId = input.projectId;
    const roles = yield* ProjectRolePort;
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const resolved = yield* roles.resolveActor(session);
        if (Option.isNone(resolved)) return denied();
        const principal = resolved.value;
        const actorId = principal.actorId;
        if (actorId !== input.expectedActor) return denied();
        const membership = principal.rolesByProject[projectId] ?? [];
        if (!principal.globalOperator && !membership.length) return denied();
        const canManage =
          principal.globalOperator ||
          membership.includes("owner") ||
          membership.includes("operator");
        if ((input.action === "cap" || input.action === "shared") && !canManage) return denied();
        if (input.action === "organization" && !principal.globalOperator) return denied();
        const members = canManage ? yield* roles.listProjectMembers(projectId) : [];
        if (input.action === "cap") {
          if (
            !members.some(
              (m) => m.actorId === input.actorId && m.projectId === projectId && m.roles.length > 0,
            )
          )
            return denied();
          // The member can already have a personal model row without a cap.
          // Compare inside the write and only audit changes we actually applied.
          const [applied] =
            yield* sql`INSERT INTO factory_member_settings (project_id,actor_id,max_cost_usd)
            SELECT ${projectId},${input.actorId},${input.maxCostUsd}
            WHERE (SELECT max_cost_usd FROM factory_member_settings
              WHERE project_id=${projectId} AND actor_id=${input.actorId}) IS ${input.expectedMaxCostUsd}
            ON CONFLICT(project_id,actor_id) DO UPDATE SET max_cost_usd=excluded.max_cost_usd
            RETURNING actor_id`;
          if (!applied) return response(409, { error: "member_limit_changed" });
          yield* sql`INSERT INTO factory_member_cap_history (project_id,actor_id,changed_by,max_cost_usd,changed_at_ms)
        VALUES (${projectId},${input.actorId},${actorId},${input.maxCostUsd},${yield* Clock.currentTimeMillis})`;
        } else if (
          input.action === "personal" ||
          input.action === "shared" ||
          input.action === "organization"
        ) {
          // Project and actor IDs are nonempty. Empty keys represent inherited defaults.
          const targetProject = input.action === "organization" ? "" : projectId;
          const key = input.action === "personal" ? actorId : "";
          yield* sql`INSERT INTO factory_member_settings (project_id,actor_id,provider_instance,model)
        VALUES (${targetProject},${key},${input.selection?.instanceId ?? null},${input.selection?.model ?? null})
        ON CONFLICT(project_id,actor_id) DO UPDATE SET provider_instance=excluded.provider_instance,model=excluded.model`;
        }
        const selections = yield* sql<{
          project_id: string;
          actor_id: string;
          provider_instance: string;
          model: string;
        }>`
      SELECT project_id, actor_id, provider_instance, model FROM factory_member_settings
      WHERE ((project_id=${projectId} AND actor_id IN ('',${actorId})) OR (project_id='' AND actor_id='')) AND provider_instance IS NOT NULL`;
        const findSelection = (id: string, scope: string = projectId) => {
          const row = selections.find((s) => s.actor_id === id && s.project_id === scope);
          return row ? { instanceId: row.provider_instance, model: row.model } : null;
        };
        const usage = yield* sql<{
          actor_id: string;
          spent: number;
          turns: number;
          pending: number;
        }>`
      SELECT billing_actor_id AS actor_id, ROUND(COALESCE(SUM(cost_usd),0),6) AS spent,
        COUNT(*) FILTER (WHERE settled_at_ms IS NOT NULL AND
          CASE WHEN status IN ('interrupted','failed') AND cost_usd=0 AND json_valid(usage_json)
          THEN json_extract(usage_json,'$.cancelledBeforePickup') IS NOT 1 ELSE 1 END) AS turns,
        COUNT(*) FILTER (WHERE settled_at_ms IS NULL OR cost_usd IS NULL OR debit_pending=1) AS pending
      FROM factory_dispatch_outbox WHERE project_id=${projectId} AND input_digest IS NOT NULL
        AND (${canManage ? 1 : 0}=1 OR billing_actor_id=${actorId}) GROUP BY billing_actor_id`;
        const caps = yield* sql<{ actor_id: string; max_cost_usd: number }>`
      SELECT actor_id,max_cost_usd FROM factory_member_settings WHERE project_id=${projectId}
      AND max_cost_usd IS NOT NULL AND (${canManage ? 1 : 0}=1 OR actor_id=${actorId})`;
        const byActor = new Map(usage.map((row) => [row.actor_id, row]));
        const limits = new Map(caps.map((row) => [row.actor_id, row.max_cost_usd]));
        const roster = [
          principal,
          ...members.filter(
            (m) => m.actorId !== actorId && m.projectId === projectId && m.roles.length > 0,
          ),
        ];
        return response(200, {
          projectId,
          actorId,
          canManage,
          personal: findSelection(actorId),
          shared: findSelection(""),
          organization: findSelection("", ""),
          canManageOrganization: principal.globalOperator,
          members: roster.map((m) => {
            const meter = byActor.get(m.actorId);
            return {
              actorId: m.actorId,
              displayName: m.displayName,
              spentUsd: meter?.spent ?? 0,
              turns: meter?.turns ?? 0,
              pending: meter?.pending ?? 0,
              maxCostUsd: limits.get(m.actorId) ?? null,
            };
          }),
        });
      }),
    );
  },
  Effect.orElseSucceed(() => response(503, { error: "member_settings_unavailable" })),
);

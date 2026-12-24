import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { RemoteCheckCursor } from "@t3tools/contracts/factoryFleet";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { ProjectRolePort, type ProjectRoleSession } from "../roles/ProjectRolePort.ts";
import { ProjectAccessGuard } from "../roles/ProjectAccessGuard.ts";
import { queueClient } from "./QueueClient.ts";
import { ConsumerId, eventsSince, readSubscription, ackSubscription } from "./Events.ts";
import { JobSpec, type JobView } from "./Protocol.ts";
import * as Jobs from "./JobStore.ts";

const beforeJobId = Schema.optionalKey(RemoteCheckCursor);
const cursor = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const decode = Schema.decodeUnknownEffect(
  Schema.Union([
    Schema.Struct({ projectId: ProjectId, action: Schema.Literal("list"), beforeJobId }),
    Schema.Struct({ projectId: ProjectId, action: Schema.Literal("events"), after: cursor }),
    Schema.Struct({
      projectId: ProjectId,
      action: Schema.Literal("subscription"),
      consumerId: ConsumerId,
    }),
    Schema.Struct({
      projectId: ProjectId,
      action: Schema.Literal("ack"),
      consumerId: ConsumerId,
      expectedActorId: SteeringAuthorId,
      expectedCursor: cursor,
      newCursor: cursor,
    }),
    Schema.Struct({
      projectId: ProjectId,
      action: Schema.Literal("cancel"),
      beforeJobId,
      expectedActorId: SteeringAuthorId,
      jobId: JobSpec.fields.jobId,
    }),
  ]),
  { onExcessProperty: "error" },
);
const fail = (status: number) => Effect.succeed(HttpServerResponse.empty({ status }));

export const handleRemoteChecks = Effect.fn("Factory.remoteChecks")(
  function* (request: HttpServerRequest.HttpServerRequest, session: ProjectRoleSession) {
    const body = yield* decode(yield* request.json.pipe(Effect.orElseSucceed(() => null)));
    const { projectId } = body;
    const guard = yield* ProjectAccessGuard;
    const roles = yield* ProjectRolePort;
    const sql = yield* SqlClient.SqlClient;
    const queue = yield* queueClient;
    const stored = Effect.provideService(SqlClient.SqlClient, queue);
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const { actorId } = yield* guard.assertProjectAccess(session, projectId, "read_request");
        const canCancel = yield* roles.canAccessProject({
          actorId,
          projectId,
          action: "manage_fleet",
        });
        if (body.action === "subscription" || body.action === "ack") {
          if (!canCancel || body.consumerId.startsWith("factory.")) return yield* fail(403);
          if (body.action === "ack") {
            if (body.expectedActorId !== actorId) return yield* fail(403);
            if (
              !(yield* ackSubscription(
                projectId,
                body.consumerId,
                body.expectedCursor,
                body.newCursor,
              ).pipe(stored))
            )
              return yield* fail(409);
          }
          yield* Jobs.list(projectId).pipe(stored);
          const page = yield* readSubscription(projectId, body.consumerId, 100).pipe(stored);
          return HttpServerResponse.jsonUnsafe({ actorId, projectId, ...page });
        }
        if (body.action === "events") {
          yield* Jobs.list(projectId).pipe(stored);
          const events = yield* eventsSince(projectId, body.after, 100).pipe(stored);
          return HttpServerResponse.jsonUnsafe({ actorId, projectId, events });
        }
        let outcome: JobView | undefined;
        if (body.action === "cancel") {
          if (!canCancel || actorId !== body.expectedActorId) return yield* fail(403);
          const current = yield* Jobs.status(body.jobId).pipe(stored);
          if (current?.job.projectId !== projectId) return yield* fail(404);
          outcome = yield* Jobs.cancel(body.jobId).pipe(stored);
        }
        return HttpServerResponse.jsonUnsafe({
          projectId,
          actorId,
          canCancel,
          ...(outcome ? { outcome } : {}),
          ...(yield* Jobs.listPage(projectId, body.beforeJobId).pipe(stored)),
        });
      }),
    );
  },
  Effect.catchTags({
    SchemaError: () => fail(400),
    ProjectRoleError: () => fail(403),
    JobStoreError: (error) =>
      fail(error.reason === "storage" ? 503 : error.reason === "not-found" ? 404 : 409),
    SqlError: () => fail(503),
  }),
);

import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import * as ExecutionLedgerStore from "../execution/ExecutionLedgerStore.ts";
import { ExecutionRpc } from "../execution/ExecutionRpc.ts";
import { runFactoryErrorWatchMigrations } from "./ErrorWatchMigrations.ts";
import * as ErrorWatchRuntime from "./ErrorWatchRuntime.ts";

export const PROJECT = ProjectId.make("project-error-watch");

/**
 * Error watch's owner side as the server composes it, over a role store keyed by session subject
 * (the ws route builds its own session object). Delivery is never reached by these tests.
 */
export const harness = () => {
  const roles = new Map<string, Record<string, FactoryProjectRole[]>>();
  const port = {
    resolveActor: (session: { readonly subject: string }) =>
      Effect.sync(() => {
        const found = roles.get(session.subject);
        return found === undefined
          ? Option.none()
          : Option.some({
              actorId: SteeringAuthorId.make(session.subject),
              displayName: TrimmedNonEmptyString.make(session.subject),
              rolesByProject: found,
              globalOperator: false,
            });
      }),
  } as unknown as ProjectRolePort["Service"];
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const layer = ErrorWatchRuntime.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ProjectRolePort, port),
        Layer.mock(ExecutionRpc)({}),
        ExecutionLedgerStore.layerWith({ checkBuilds: false }),
      ),
    ),
    Layer.provideMerge(sqlite),
  );
  return {
    layer,
    setRoles: (subject: string, next: Record<string, FactoryProjectRole[]>) => {
      roles.set(subject, next);
    },
    migrate: runFactoryErrorWatchMigrations(),
  };
};

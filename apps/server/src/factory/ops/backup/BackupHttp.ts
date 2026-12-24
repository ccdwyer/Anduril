import {
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthFilesystemReadScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import { BackupCommand } from "@t3tools/contracts/computerSetup";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { EnvironmentAuth, type AuthenticatedSession } from "../../../auth/EnvironmentAuth.ts";
import { deriveAuthClientMetadata } from "../../../auth/utils.ts";
import { canManageServerSetup } from "../../../project/ComputerSetupHttp.ts";
import { ProjectRolePort, type ProjectRoleSession } from "../../roles/ProjectRolePort.ts";
import { makeBackupSchedule } from "./BackupSchedule.ts";

const decode = Schema.decodeUnknownOption(BackupCommand, { onExcessProperty: "error" });
export const mayBackUp = Effect.fn("BackupHttp.authorize")(function* (
  session: ProjectRoleSession,
  device: string | undefined,
  resolve: ProjectRolePort["Service"]["resolveActor"],
) {
  return (
    device === "desktop" &&
    [
      AuthAccessWriteScope,
      AuthEnvironmentMaintainScope,
      AuthFilesystemReadScope,
      AuthSettingsWriteScope,
    ].every((scope) => session.scopes.includes(scope)) &&
    (yield* canManageServerSetup(session, resolve))
  );
});

export const makeBackupHandler = Effect.fn("BackupHttp.make")(function* () {
  const auth = yield* EnvironmentAuth;
  const roles = yield* ProjectRolePort;
  const run = yield* makeBackupSchedule();
  const handle = Effect.fn("BackupHttp.handle")(function* (
    request: HttpServerRequest.HttpServerRequest,
    session: AuthenticatedSession,
  ) {
    const denied = HttpServerResponse.empty({ status: 403 });
    if (deriveAuthClientMetadata({ request }).deviceType !== "desktop") return denied;
    const device = (yield* auth.listSessions()).find((row) => row.sessionId === session.sessionId)
      ?.client.deviceType;
    if (!(yield* mayBackUp(session, device, roles.resolveActor))) return denied;
    const command = decode(yield* request.json);
    if (Option.isNone(command)) return HttpServerResponse.empty({ status: 400 });
    const result = yield* run(command.value);
    return result
      ? HttpServerResponse.jsonUnsafe(result)
      : HttpServerResponse.empty({ status: 204 });
  });
  const ctx = yield* Effect.context<Effect.Services<ReturnType<typeof handle>>>();
  return (request: HttpServerRequest.HttpServerRequest, session: AuthenticatedSession) =>
    handle(request, session).pipe(
      Effect.provideContext(ctx),
      Effect.catchCause(() => Effect.succeed(HttpServerResponse.empty({ status: 503 }))),
    );
});

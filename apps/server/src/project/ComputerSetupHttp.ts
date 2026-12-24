import {
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
} from "@t3tools/contracts/auth";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ComputerSetupCommand, type ComputerSetupResponse } from "@t3tools/contracts/computerSetup";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { ServerConfig } from "../config.ts";
import { workerServe } from "../factory/distributed/WorkerServe.ts";
import { readOwnerTable } from "../factory/roles/FirstOwner.ts";
import {
  INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT,
  type AuthenticatedSession,
} from "../auth/EnvironmentAuth.ts";
import { ProjectRolePort, type ProjectRoleSession } from "../factory/roles/ProjectRolePort.ts";
import {
  checkProjectBuildTool,
  webToolStatus,
  webVerifierDisabledBy,
} from "../factory/roles/ProjectReadiness.ts";
import { readProjectProducts, suggestProducts } from "../factory/roles/ProjectProducts.ts";
import {
  isolationAvailable,
  isolationProblem,
} from "../factory/verification/CandidateIsolation.ts";
import { checkWebBrowser, installWebBrowser } from "./WebCheckBrowser.ts";
import { teamAgentsFor } from "../factory/features/TeamComputers.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ProjectService } from "./ProjectService.ts";
import { checkComputerTools, installGit } from "./ComputerTools.ts";
import { disablePreparation, inspectProjectSetup, prepareProject } from "./ComputerSetup.ts";

export const computerCheckTargets = Effect.fn("ComputerSetup.targets")(function* (
  sql: SqlClient.SqlClient,
  project: { readonly id: string; readonly workspaceRoot: string },
) {
  const choice =
    (yield* readProjectProducts(project.id, sql))?.choice ??
    (yield* suggestProducts(
      yield* FileSystem.FileSystem,
      yield* Path.Path,
      project.workspaceRoot,
      false,
    ));
  const wantsWeb = choice === "web" || choice === "both";
  const disabledBy = wantsWeb ? yield* webVerifierDisabledBy : undefined;
  const web = wantsWeb && !disabledBy;
  return { web, disabledBy, choice };
});

export const canManageServerSetup = Effect.fn("ComputerSetup.canManageServerSetup")(function* (
  session: ProjectRoleSession,
  resolveActor: ProjectRolePort["Service"]["resolveActor"],
) {
  return (
    session.scopes.includes(AuthOrchestrationReadScope) &&
    session.scopes.includes(AuthOrchestrationOperateScope) &&
    session.scopes.includes(AuthFilesystemWriteScope) &&
    session.scopes.includes(AuthTerminalOperateScope) &&
    ((session.subject === INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT &&
      (yield* readOwnerTable()) !== "owned") ||
      Option.getOrUndefined(
        yield* resolveActor(session).pipe(Effect.orElseSucceed(() => Option.none())),
      )?.globalOperator === true)
  );
});

export const checkServerSetup = Effect.fn("ComputerSetup.server")(function* (
  cmd: Exclude<ComputerSetupCommand, { action: "install-git" | "worker-address" }>,
  session: ProjectRoleSession,
  server: Pick<ServerConfig["Service"], "mode" | "webChecksSetup"> | undefined,
  resolveActor: ProjectRolePort["Service"]["resolveActor"],
) {
  const setup = server?.webChecksSetup;
  const canManage = setup && (yield* canManageServerSetup(session, resolveActor));
  const changes = cmd.action === "web-checks" || cmd.action === "building-off";
  const next = cmd.action !== "web-checks" ? undefined : cmd.enabled ? "web" : "building";
  if (changes) {
    if (!setup || !canManage) return { error: "denied" } as const;
    if (cmd.action === "building-off" ? !setup.canTurnOff : cmd.enabled === setup.enabled)
      return { error: "invalid" } as const;
    const error = yield* setup
      .save(next)
      .pipe(Effect.match({ onSuccess: () => undefined, onFailure: (reason) => reason }));
    if (error) return { error } as const;
  }
  const saved =
    setup && canManage
      ? yield* changes ? setup.read.pipe(Effect.orElseSucceed(() => next)) : setup.read
      : undefined;
  const control =
    setup && canManage
      ? {
          webChecks: {
            ...(server.mode === "desktop" ? { desktop: true } : {}),
            managed: setup.managed,
            enabled: setup.enabled,
            building: setup.building,
            saved: saved === "web",
            restarting: saved !== setup.started,
            restartPending: setup.restartPending(),
            ...(setup.restarts ? { restarts: true } : {}),
            ...(setup.canTurnOff ? { canTurnOff: true } : {}),
            ...(setup.failed ? { failed: true } : {}),
          },
        }
      : server?.mode === "desktop" && setup && !setup.enabled
        ? { webChecksOptIn: true }
        : {};
  if (cmd.projectId === undefined) {
    const disabled = server?.mode === "web" && !setup ? yield* webVerifierDisabledBy : undefined;
    return {
      ...control,
      ...(disabled ? { webVerifierDisabledBy: disabled } : {}),
      tools: yield* checkComputerTools(),
    };
  }
  return control;
});

type ServerSetupCommand = Parameters<typeof checkServerSetup>[0];
type SetupServer = Parameters<typeof checkServerSetup>[2];

/** Looks the project up before anything is saved: an answer that says "error" must not restart the server. */
export const checkProjectSetup = Effect.fn("ComputerSetup.checkProject")(function* <
  P extends { readonly deletedAt: unknown; readonly archivedAt?: unknown },
  E,
  R,
  E2,
  R2,
>(
  cmd: ServerSetupCommand,
  session: ProjectRoleSession,
  server: SetupServer,
  resolveActor: ProjectRolePort["Service"]["resolveActor"],
  project: Effect.Effect<Option.Option<P>, E, R>,
  details: (
    project: P,
    control: ComputerSetupResponse,
  ) => Effect.Effect<ComputerSetupResponse, E2, R2>,
) {
  const found = yield* project;
  if (Option.isNone(found) || found.value.deletedAt || found.value.archivedAt)
    return { error: "unavailable" } as const;
  const control: ComputerSetupResponse = yield* checkServerSetup(
    cmd,
    session,
    server,
    resolveActor,
  );
  if (control.error) return control;
  const reply = details(found.value, control);
  return cmd.action === "web-checks" || cmd.action === "building-off"
    ? yield* reply.pipe(Effect.orElseSucceed(() => control))
    : yield* reply;
});

/** One change of a kind at a time. A server that is about to restart takes no second choice. */
export const makeSetupGate = (server: SetupServer) => {
  const changing = new Set<string>();
  return <E, R>(
    command: ComputerSetupCommand,
    action: Effect.Effect<ComputerSetupResponse, E, R>,
  ): Effect.Effect<ComputerSetupResponse, E, R> => {
    if (command.action === "check") return action;
    const key =
      command.action === "web-checks" || command.action === "building-off"
        ? "checks"
        : command.action === "worker-address"
          ? command.action
          : command.action === "install-git" || command.action === "install-browser"
            ? "installer"
            : "project:" + command.projectId;
    return Effect.suspend((): Effect.Effect<ComputerSetupResponse, E, R> => {
      if (changing.has(key) || (key === "checks" && server?.webChecksSetup?.restartPending()))
        return Effect.succeed({ error: "busy" as const });
      changing.add(key);
      return action.pipe(
        Effect.ensuring(Effect.sync(() => changing.delete(key))),
        key === "checks" && server?.webChecksSetup
          ? Effect.ensuring(server.webChecksSetup.replied)
          : (self) => self,
      );
    });
  };
};

const decode = Schema.decodeUnknownOption(ComputerSetupCommand, { onExcessProperty: "error" });
export const makeComputerSetup = Effect.fn("ComputerSetup.make")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectService;
  const providers = yield* ProviderRegistry;
  const settings = yield* ServerSettingsService;
  const roles = yield* ProjectRolePort;
  const server = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig));
  const gate = makeSetupGate(server);
  const checkProject = Effect.fn("ComputerSetup.project")(function* (
    cmd: Exclude<ComputerSetupCommand, { action: "install-git" | "worker-address" }>,
    projectId: ProjectId,
    project: Option.Option.Value<Effect.Success<ReturnType<typeof projects.getById>>>,
    session: ProjectRoleSession,
    control: ComputerSetupResponse,
  ) {
    const { web, disabledBy, choice } = yield* computerCheckTargets(sql, project);
    const problem = web
      ? yield* checkProjectBuildTool(projectId, sql, project.workspaceRoot)
      : (choice === "phone" || choice === "other") &&
          !(yield* Effect.promise(() => isolationAvailable(project.workspaceRoot)))
        ? isolationProblem
        : undefined;
    const actor = web
      ? yield* roles.resolveActor(session).pipe(Effect.orElseSucceed(() => Option.none()))
      : Option.none();
    const canInstallBrowser =
      session.scopes.includes(AuthOrchestrationReadScope) &&
      session.scopes.includes(AuthOrchestrationOperateScope) &&
      session.scopes.includes(AuthFilesystemWriteScope) &&
      session.scopes.includes(AuthTerminalOperateScope) &&
      Option.isSome(actor) &&
      actor.value.rolesByProject[projectId]?.includes("owner") === true;
    if (cmd.action === "install-browser") {
      if (!canInstallBrowser) return { error: "denied" } as const;
      if (!(yield* installWebBrowser(project.workspaceRoot))) return { error: "failed" } as const;
    }
    const tools = yield* checkComputerTools();
    if (cmd.action === "disable") yield* disablePreparation(project);
    if (cmd.action === "prepare") {
      const error = yield* prepareProject(project, cmd.fingerprint);
      if (error) return { error } as const;
    }
    const agents = yield* teamAgentsFor([project], providers, settings, () =>
      Effect.succeed(true),
    ).pipe(Effect.orElseSucceed(() => []));
    return {
      tools,
      ...control,
      ...webToolStatus(problem),
      ...(web
        ? {
            browserReady:
              cmd.action === "install-browser" || (yield* checkWebBrowser(project.workspaceRoot)),
            canInstallBrowser,
          }
        : {}),
      ...(disabledBy ? { webVerifierDisabledBy: disabledBy } : {}),
      agentReady: agents.length > 0,
      project: yield* inspectProjectSetup(project, tools.git),
    };
  });
  const run = Effect.fn("ComputerSetup.run")(function* (
    cmd: ComputerSetupCommand,
    session: ProjectRoleSession,
  ) {
    if (cmd.action === "worker-address") {
      if (!(yield* canManageServerSetup(session, roles.resolveActor)))
        return { error: "denied" } as const;
      return yield* workerServe(cmd.operation);
    }
    if (cmd.action === "install-git") {
      const installer = yield* installGit();
      return installer === "busy" ? ({ error: installer } as const) : { installer };
    }
    const { projectId } = cmd;
    if (projectId === undefined)
      return yield* checkServerSetup(cmd, session, server, roles.resolveActor);
    return yield* checkProjectSetup(
      cmd,
      session,
      server,
      roles.resolveActor,
      projects.getById(projectId),
      (project, control) => checkProject(cmd, projectId, project, session, control),
    );
  });
  const ctx = yield* Effect.context<Effect.Services<ReturnType<typeof run>>>();
  return (
    command: ComputerSetupCommand,
    session: ProjectRoleSession,
  ): Effect.Effect<ComputerSetupResponse> => {
    if (
      !session.scopes.includes(AuthEnvironmentMaintainScope) ||
      !session.scopes.includes(AuthAccessWriteScope) ||
      !session.scopes.includes(AuthFilesystemReadScope) ||
      (command.action !== "check" &&
        (!session.scopes.includes(AuthFilesystemWriteScope) ||
          !session.scopes.includes(AuthTerminalOperateScope)))
    )
      return Effect.succeed({ error: "denied" });
    return gate(
      command,
      run(command, session).pipe(
        Effect.provideContext(ctx),
        Effect.orElseSucceed(() => ({ error: "unavailable" as const })),
      ),
    );
  };
});

export const handleComputerSetup = (run: Effect.Success<ReturnType<typeof makeComputerSetup>>) =>
  Effect.fn("ComputerSetup.handle")(function* (
    request: HttpServerRequest.HttpServerRequest,
    session: AuthenticatedSession,
  ) {
    const parsed = decode(yield* request.json.pipe(Effect.orElseSucceed(() => null)));
    const reply = Option.isSome(parsed)
      ? yield* run(parsed.value, session)
      : { error: "invalid" as const };
    return HttpServerResponse.jsonUnsafe(reply, { status: reply.error === "denied" ? 403 : 200 });
  });

import {
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  ComputerSetupCommand,
  type ComputerSetupResponse,
} from "@t3tools/contracts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { type HttpServerRequest, HttpServerResponse } from "effect/http";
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
  if (cmd.action === "web-checks") {
    if (!setup || !canManage) return { error: "denied" } as const;
    if (cmd.enabled === setup.enabled) return { error: "invalid" } as const;
    yield* setup.save(cmd.enabled ? "web" : "building");
  }
  if (cmd.action === "building-off") {
    if (!setup || !canManage) return { error: "denied" } as const;
    if (!setup.canTurnOff) return { error: "invalid" } as const;
    yield* setup.save(undefined);
  }
  const saved = setup && canManage ? yield* setup.read : undefined;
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

const decode = Schema.decodeUnknownOption(ComputerSetupCommand, { onExcessProperty: "error" });
export const makeComputerSetup = Effect.fn("ComputerSetup.make")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectService;
  const providers = yield* ProviderRegistry;
  const settings = yield* ServerSettingsService;
  const roles = yield* ProjectRolePort;
  const server = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig));
  const changing = new Set<string>();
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
    const control = yield* checkServerSetup(cmd, session, server, roles.resolveActor);
    if ("error" in control || cmd.projectId === undefined) return control;
    const found = yield* projects.getById(cmd.projectId);
    if (Option.isNone(found) || found.value.deletedAt || found.value.archivedAt)
      return { error: "unavailable" } as const;
    const project = found.value;
    const { web, disabledBy, choice } = yield* computerCheckTargets(sql, project);
    const problem = web
      ? yield* checkProjectBuildTool(cmd.projectId, sql, project.workspaceRoot)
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
      actor.value.rolesByProject[cmd.projectId]?.includes("owner") === true;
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
    const action = run(command, session).pipe(
      Effect.provideContext(ctx),
      Effect.orElseSucceed(() => ({ error: "unavailable" as const })),
    );
    if (command.action === "check") return action;
    const key =
      command.action === "web-checks" || command.action === "building-off"
        ? "checks"
        : command.action === "worker-address"
          ? command.action
          : command.action === "install-git" || command.action === "install-browser"
            ? "installer"
            : "project:" + command.projectId;
    return Effect.suspend((): Effect.Effect<ComputerSetupResponse> => {
      if (changing.has(key)) return Effect.succeed({ error: "busy" as const });
      changing.add(key);
      return action.pipe(
        Effect.ensuring(Effect.sync(() => changing.delete(key))),
        key === "checks" && server?.webChecksSetup
          ? Effect.ensuring(server.webChecksSetup.replied)
          : (self) => self,
      );
    });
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

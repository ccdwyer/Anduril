import {
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import { type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type FactoryTeamCatalog,
  FactoryTeamCommand,
  type FactoryTeamRequest,
  type FactoryTeamResponse,
} from "@t3tools/contracts/factoryTeamRequests";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import {
  type AuthenticatedSession,
  EnvironmentAuth,
  MCP_CLIENT_SUBJECT,
} from "../../auth/EnvironmentAuth.ts";
import { withoutParentSpan } from "../../serverActivation.ts";
import type { AgentTurn } from "../../workflows/WorkflowAgents.ts";
import { sha256Hex } from "../authoring/registry/CanonicalSerializer.ts";
import { buildsDecision } from "../execution/BuildsSwitch.ts";
import { ProjectAccessGuard, canSubmitWork } from "../roles/ProjectAccessGuard.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { readInstalledControlMode } from "../steering/FactoryDrainControl.ts";
import { type ComputerCheckout, makeTeamComputers } from "./TeamComputers.ts";
import { placeTeamTasks, teamInventory } from "./TeamPlacement.ts";
import { planTeamRequest } from "./TeamPlanner.ts";
import {
  makeTeamStore,
  type TeamRequest,
  type TeamBinding,
  type TeamSubmission,
} from "./TeamStore.ts";

type Session = Pick<AuthenticatedSession, "sessionId" | "subject" | "scopes">;
type RequestKey = Pick<TeamRequest, "projectId" | "actorId" | "requestId">;
type ChildKey = RequestKey & { readonly key: string };
type Command = Extract<FactoryTeamCommand, { action: "start" }>;
type Dependencies = {
  computers: Effect.Success<typeof makeTeamComputers>;
  plan: (
    input: Parameters<typeof planTeamRequest>[0],
  ) => Effect.Effect<NonNullable<FactoryTeamResponse["plan"]>>;
  sessionActive: (session: Session) => Effect.Effect<boolean>;
};
const refused = (error: NonNullable<FactoryTeamResponse["error"]>): FactoryTeamResponse => ({
  error,
});
const publicRequest = ({ requestId, prompt, children }: TeamRequest): FactoryTeamRequest => ({
  requestId,
  prompt,
  children: children.map(({ key, task, checkout, status, result, receipt }) => ({
    key,
    task,
    title: checkout.title,
    computer: checkout.computer,
    status,
    ...(result !== null && typeof result === "object"
      ? { notice: result, result: null }
      : { result }),
    environmentId: checkout.environmentId,
    threadId: receipt ? ThreadId.make(receipt.threadId) : null,
  })),
});

// A lost computer may be asleep for hours, so keep asking, but rarely.
const RETRY_DELAY = Duration.seconds(30);
const MAX_RETRY_DELAY = Duration.minutes(5);

const dispatchKey = (...parts: string[]) => sha256Hex(JSON.stringify(parts));

function sameRequest(previous: TeamRequest, command: Command) {
  return (
    previous.prompt === command.prompt &&
    previous.children.length === command.tasks.length &&
    previous.children.every(
      ({ key, task }, i) => key === command.tasks[i]?.key && task === command.tasks[i]?.task,
    )
  );
}

function instructions(input: TeamSubmission, child: TeamSubmission["children"][number]) {
  // Leave room under the peer prompt limit for the full request and this agent's own task.
  const parts = input.children.map(({ task, checkout }) => ({
    project: checkout.title.slice(0, 200),
    task: task.slice(0, 1200),
  }));
  return [
    "Implement the assigned part of this team request in your own project and worktree. Other agents are handling the other assignments in parallel. Agree on the shared interfaces described in the plan. Stay within this checkout. Do not publish, merge or deploy.",
    "Run appropriate checks. Report the changes, verification, and any dependencies or open questions for the other projects.",
    JSON.stringify({
      request: input.prompt,
      assignedProject: child.checkout.title.slice(0, 200),
      assignment: child.task,
      plan: parts,
    }),
  ].join("\n");
}

export const makeTeamRequests = Effect.fn("TeamRequests.make")(function* ({
  computers,
  plan,
  sessionActive,
}: Dependencies) {
  const sql = yield* SqlClient.SqlClient;
  const scope = yield* Effect.scope;
  const roles = yield* ProjectRolePort;
  const guard = yield* ProjectAccessGuard;
  const store = yield* makeTeamStore;
  const enabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(Effect.orElseSucceed(() => false));
  const lock = yield* Semaphore.make(1);
  const load = new Map<string, number>();
  const stops = new Map<string, Set<Latch.Latch>>();
  const requestKey = ({ projectId, actorId, requestId }: RequestKey) =>
    dispatchKey("team", projectId, actorId, requestId);
  const startHold = Effect.fn("TeamRequests.startHold")(function* (projectId: ProjectId) {
    const builds = yield* buildsDecision(sql, projectId);
    if (builds === "unreadable" || builds === "unchecked") return "unreadable";
    if (builds !== null) return "builds_off";
    const mode = yield* readInstalledControlMode(sql).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Could not read the factory control, so team agents stay off", { cause }),
      ),
      Effect.orElseSucceed(() => "unreadable" as const),
    );
    return mode === "open" ? null : mode;
  });
  const access = Effect.fn("TeamRequests.access")(function* (
    session: Session,
    projectId: ProjectId,
  ) {
    const principal = yield* guard.assertProjectAccess(session, projectId, "read_request");
    const assigned = principal.rolesByProject[projectId] ?? [];
    const admin =
      (principal.globalOperator || assigned.includes("owner")) &&
      session.scopes.includes(AuthAccessWriteScope) &&
      session.scopes.includes(AuthEnvironmentMaintainScope);
    const canStart =
      (assigned.includes("pm") || assigned.includes("owner")) &&
      (yield* canSubmitWork(roles, principal.actorId, projectId));
    return { actorId: principal.actorId, canStart, admin };
  });

  const interrupt = (receipt: AgentTurn) =>
    computers.interrupt(receipt, { once: true }).pipe(
      Effect.timeout("12 seconds"),
      Effect.orElseSucceed(() => null),
    );
  const watch = Effect.fn("TeamRequests.watch")(function* (
    key: ChildKey,
    initial: AgentTurn | null,
    checkout?: ComputerCheckout,
  ) {
    let receipt = initial;
    let delay = RETRY_DELAY;
    const id = requestKey(key);
    while (true) {
      // Register before checking the database so Stop during a peer call is not lost.
      const stop = Latch.makeUnsafe();
      const group = stops.get(id) ?? new Set<Latch.Latch>();
      group.add(stop);
      stops.set(id, group);
      try {
        const tried = DateTime.formatIso(yield* DateTime.now);
        let final = false;
        if (!receipt && checkout) {
          const found = yield* computers
            .lookup({ key: dispatchKey(id, key.key), checkout })
            .pipe(Effect.result);
          if (found._tag === "Failure") final = !!found.failure.final;
          else if (found.success) {
            receipt = found.success;
            if (!(yield* store.recordLaunch({ ...key, receipt, recovered: true }))) return;
          }
        }
        if (receipt) {
          if (yield* store.stopRequested(key)) yield* interrupt(receipt);
          const result = yield* computers.result(receipt).pipe(Effect.result);
          if (result._tag === "Success") {
            const { ending, detail, reply } = result.success;
            yield* store.finish({
              ...key,
              // A failed turn whose error could not be read is still a failed task.
              status: ending === "unreadable" ? "failed" : ending,
              result: (reply || detail).slice(0, 4000) || null,
            });
            return;
          }
          final = !!result.failure.final;
        }
        if (final) {
          yield* store.finish({
            ...key,
            status: "failed",
            result: { code: "check-failed" },
          });
          return;
        }
        yield* store.finish({
          ...key,
          status: "unknown",
          result: { code: "last-checked", at: tried },
        });
        yield* stop.await.pipe(Effect.timeoutOption(delay));
        delay = Duration.min(Duration.times(delay, 2), MAX_RETRY_DELAY);
      } finally {
        group.delete(stop);
        if (!group.size && stops.get(id) === group) stops.delete(id);
      }
    }
  });
  const launch = Effect.fn("TeamRequests.launch")(function* (
    session: Session,
    submission: TeamSubmission,
    child: TeamSubmission["children"][number],
    revision: number,
  ) {
    const { projectId, actorId, requestId } = submission;
    const key = { projectId, actorId, requestId, key: child.key };
    if (!(yield* store.claim(key))) return;
    const allowed = Effect.gen(function* () {
      const current = yield* access(session, projectId);
      return (
        current.actorId === actorId &&
        current.canStart &&
        (yield* sessionActive(session)) &&
        (yield* startHold(projectId)) === null &&
        (yield* store.readConfig(projectId)).revision === revision &&
        !(yield* store.stopRequested(key))
      );
    }).pipe(Effect.orElseSucceed(() => false));
    const refuse = store.finish({ ...key, status: "stopped", result: null });
    if (!(yield* allowed)) {
      yield* refuse;
      return;
    }
    const runId = requestKey(key);
    const launched = yield* computers
      .start({
        checkout: child.checkout,
        key: dispatchKey(runId, child.key),
        requestId: runId,
        title: (child.checkout.title + " · " + submission.prompt).slice(0, 120).trim(),
        prompt: instructions(submission, child),
        allowed,
      })
      .pipe(Effect.result);
    if (launched._tag === "Failure") {
      // A lost response can follow a paid turn. Never send it to a second computer.
      yield* store.finish({
        ...key,
        status: launched.failure.final ? "not-started" : "unknown",
        result: launched.failure.final ? { code: "launch-refused" } : null,
      });
      if (!launched.failure.final) yield* watch(key, null, child.checkout);
      return;
    }
    const receipt = launched.success;
    if (receipt === null) {
      yield* refuse;
      return;
    }
    if (yield* store.recordLaunch({ ...key, receipt })) yield* watch(key, receipt);
  });
  const track = Effect.fn("TeamRequests.track")(function* <E>(
    machine: string,
    key: ChildKey,
    work: Effect.Effect<void, E>,
  ) {
    load.set(machine, (load.get(machine) ?? 0) + 1);
    yield* work.pipe(
      Effect.interruptible,
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          if (Cause.hasInterruptsOnly(cause)) return;
          yield* Effect.logWarning("Could not confirm team agent status", { key });
          yield* store.finish({ ...key, status: "unknown", result: null }).pipe(Effect.ignore);
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          const count = (load.get(machine) ?? 1) - 1;
          if (count) load.set(machine, count);
          else load.delete(machine);
        }),
      ),
      withoutParentSpan,
      Effect.forkIn(scope),
    );
  });
  if (enabled) {
    const active = yield* store.markAbandonedLaunches().pipe(
      Effect.andThen(store.reachableAgents()),
      Effect.catch(() => Effect.logWarning("Could not resume team requests").pipe(Effect.as([]))),
    );
    const missing = yield* store.missingReceipts().pipe(Effect.orElseSucceed(() => []));
    for (const { key, checkout } of missing)
      yield* track(checkout.environmentId, key, watch(key, null, checkout));
    for (const { machine, key, receipt } of active) yield* track(machine, key, watch(key, receipt));
  }
  const history = Effect.fn("TeamRequests.history")(function* (
    projectId: ProjectId,
    actorId: TeamRequest["actorId"],
    before?: string,
    include?: string,
  ) {
    const { requests, nextCursor } = yield* store.page({ projectId, actorId }, before, include);
    return { requests: requests.map(publicRequest), ...(nextCursor ? { nextCursor } : {}) };
  });

  const processCommand = Effect.fn("TeamRequests.process")(function* (
    command: FactoryTeamCommand,
    session: Session,
  ) {
    if (
      !enabled ||
      !session.sessionId ||
      session.subject === MCP_CLIENT_SUBJECT ||
      !session.scopes.includes(AuthOrchestrationReadScope) ||
      !session.scopes.includes(AuthOrchestrationOperateScope)
    )
      return refused("denied");
    const { projectId } = command;
    const { actorId, admin, canStart } = yield* access(session, projectId);
    const owner = { projectId, actorId };
    if (command.action === "history")
      return yield* history(projectId, actorId, command.before, command.include);
    if (command.action === "stop") {
      const key = { ...owner, requestId: command.requestId };
      if (!(yield* store.requestStop(key))) return refused("denied");
      const stopped = yield* Effect.forEach(
        yield* store.reachableAgents(key),
        ({ receipt }) => interrupt(receipt),
        { concurrency: 8 },
      );
      const waiting = stops.get(requestKey(key));
      stops.delete(requestKey(key));
      if (waiting) for (const stop of waiting) yield* stop.open;
      if (stopped.includes(null)) return refused("unavailable");
      return yield* history(projectId, actorId);
    }
    if (command.action === "save" && !admin) return refused("denied");
    if (command.action === "plan" || command.action === "start") {
      if (!canStart) return refused("denied");
      if (command.action === "start") {
        const previous = yield* store.getRequest({ ...owner, requestId: command.requestId });
        if (previous)
          return sameRequest(previous, command)
            ? yield* history(projectId, actorId, undefined, command.requestId)
            : refused("changed");
        if (new Set(command.tasks.map((t) => t.key)).size !== command.tasks.length)
          return refused("invalid");
      }
    }
    const live = yield* computers.discover(projectId);
    const config = yield* store.readConfig(projectId);
    if ("revision" in command && command.revision !== config.revision) return refused("changed");
    let inventory = teamInventory(live, config.checkouts);
    let revision = config.revision;
    const current = yield* access(session, projectId);
    if (
      current.actorId !== actorId ||
      current.admin !== admin ||
      current.canStart !== canStart ||
      !(yield* sessionActive(session))
    )
      return refused("denied");
    const hold = yield* startHold(projectId);
    const paused = hold === null || hold === "builds_off" ? {} : { paused: hold };
    const disabled = { ...refused("disabled"), ...paused };
    if (command.action === "save") {
      const checkouts: TeamBinding[] = [];
      const descriptions = new Map<string, string>();
      const ids = new Set<string>();
      for (const target of command.targets) {
        const row = inventory.get(target.id);
        if (!row || ids.has(target.id)) return refused("changed");
        ids.add(target.id);
        const { key } = row.binding;
        const description = target.description.trim();
        if (descriptions.has(key) && descriptions.get(key) !== description)
          return refused("invalid");
        descriptions.set(key, description);
        checkouts.push({ ...row.binding, description });
      }
      if (!(yield* store.saveConfig({ projectId, expectedRevision: revision, checkouts })))
        return refused("changed");
      revision++;
      inventory = teamInventory(live, checkouts);
    }
    if (command.action === "start") {
      if (hold !== null) return disabled;
      if (command.tasks.some((task) => !config.checkouts.some((c) => c.key === task.key)))
        return refused("denied");
      return yield* lock.withPermit(
        Effect.gen(function* () {
          const children = placeTeamTasks(command.tasks, inventory, load);
          if (!children) return refused("offline");
          const submission = {
            ...owner,
            requestId: command.requestId,
            prompt: command.prompt,
            children,
          };
          const added = yield* store.submit({ ...submission, expectedRevision: revision });
          if (added) {
            for (const child of children) {
              yield* track(
                child.checkout.environmentId,
                { ...owner, requestId: command.requestId, key: child.key },
                launch(session, submission, child, revision),
              );
            }
          } else {
            const prior = yield* store.getRequest(submission);
            if (!prior || !sameRequest(prior, command)) return refused("changed");
          }
          return yield* history(projectId, actorId);
        }).pipe(Effect.uninterruptible),
      );
    }
    const catalog: FactoryTeamCatalog = {
      admin,
      canStart,
      buildsEnabled: hold === null,
      ...paused,
      revision,
      targets: [...inventory].flatMap(([id, { binding, selected, live }]) => {
        if (!admin && !selected) return [];
        const { key, title, computer, description } = binding;
        return [{ id, key, title, computer, description, ready: !!live?.ready, selected }];
      }),
    };
    if (command.action === "plan") {
      if (hold !== null) return disabled;
      const projects = [
        ...new Map(
          config.checkouts.map(({ key, title, description }) => [key, { key, title, description }]),
        ).values(),
      ];
      const planned = yield* plan({ projectId, request: command.prompt, projects });
      const stillAllowed = yield* access(session, projectId);
      if (
        stillAllowed.actorId !== actorId ||
        !stillAllowed.canStart ||
        stillAllowed.admin !== admin
      )
        return refused("denied");
      if ((yield* store.readConfig(projectId)).revision !== revision) return refused("changed");
      return { catalog, plan: planned };
    }
    return { catalog };
  });
  const execute = (
    command: FactoryTeamCommand,
    session: Session,
  ): Effect.Effect<FactoryTeamResponse> =>
    processCommand(command, session).pipe(
      Effect.catchTags({ ProjectRoleError: () => Effect.succeed(refused("denied")) }),
      Effect.orElseSucceed(() => refused("unavailable")),
    );
  return { execute };
});

export class TeamRequests extends Context.Service<
  TeamRequests,
  Effect.Success<ReturnType<typeof makeTeamRequests>>
>()("t3/factory/features/TeamRequests") {}
export const layer = Layer.effect(
  TeamRequests,
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth;
    const context = yield* Effect.context<Effect.Services<ReturnType<typeof planTeamRequest>>>();
    return yield* makeTeamRequests({
      computers: yield* makeTeamComputers,
      plan: (input) => planTeamRequest(input).pipe(Effect.provideContext(context)),
      sessionActive: (session) =>
        auth.listSessions().pipe(
          Effect.map((sessions) =>
            sessions.some(
              (s) => s.sessionId === session.sessionId && s.subject === session.subject,
            ),
          ),
          Effect.orElseSucceed(() => false),
        ),
    });
  }).pipe(Effect.orDie),
);

const decode = Schema.decodeUnknownOption(FactoryTeamCommand, { onExcessProperty: "error" });
export const handleTeamRequests = (service: TeamRequests["Service"]) =>
  Effect.fn("TeamRequests.handle")(function* (
    request: HttpServerRequest.HttpServerRequest,
    session: Session,
  ) {
    const command = decode(yield* request.json.pipe(Effect.orElseSucceed(() => null)));
    const response = Option.isSome(command)
      ? yield* service.execute(command.value, session)
      : refused("invalid");
    return HttpServerResponse.jsonUnsafe(response, {
      status: response.error === "denied" ? 403 : 200,
    });
  });

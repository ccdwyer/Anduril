import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import type {
  FactoryTeamCommand,
  FactoryTeamPause,
  FactoryTeamResponse,
} from "@t3tools/contracts/factoryTeamRequests";
import { useGT } from "gt-react";
import { HistoryIcon, MonitorIcon, NetworkIcon, PlusIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { Textarea } from "../../components/ui/textarea";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { randomUUID } from "../../lib/utils";
import { peerLinkEnvironment } from "../../state/peerLinks";
import {
  historySettles,
  type PendingStart,
  readPendingStart,
  savePendingStart,
  settlePendingStart,
  type StartCommand,
} from "./pendingTeamRequest";
import { teamRequest } from "./teamRequestApi";

const LinkEnvironmentDialog = lazy(async () => ({
  default: (await import("../../components/settings/LinkedEnvironmentsSettings"))
    .LinkEnvironmentDialog,
}));

type Scope = { environmentId: EnvironmentId; projectId: ProjectId };
type Catalog = NonNullable<FactoryTeamResponse["catalog"]>;
type Requests = NonNullable<FactoryTeamResponse["requests"]>;
type Agent = Requests[number]["children"][number];
type Plan = NonNullable<FactoryTeamResponse["plan"]>;
type Send = (
  command: FactoryTeamCommand,
  refused?: (error: FactoryTeamResponse["error"]) => void,
) => Promise<FactoryTeamResponse | null>;

function byProject(targets: Catalog["targets"]) {
  const projects = new Map<string, Catalog["targets"][number][]>();
  for (const target of targets) {
    const copies = projects.get(target.key);
    if (copies) copies.push(target);
    else projects.set(target.key, [target]);
  }
  return projects;
}

type TeamRequestProps = Scope & { actorId: SteeringAuthorId; request?: typeof teamRequest };

export function TeamRequests(scope: TeamRequestProps) {
  const gt = useGT();
  return (
    <Dialog>
      <DialogTrigger render={<Button variant="outline" size="compact" />}>
        <NetworkIcon aria-hidden />
        {gt`Team request`}
      </DialogTrigger>
      <DialogPopup>
        <RequestPanel {...scope} />
      </DialogPopup>
    </Dialog>
  );
}

function RequestPanel({
  environmentId,
  projectId,
  actorId,
  request = teamRequest,
}: TeamRequestProps) {
  const gt = useGT();
  const owner = { environmentId, projectId, actorId };
  const [view, setView] = useState<"compose" | "configure" | "review" | "history">("compose");
  const [prompt, setPrompt] = useState("");
  const [catalog, setCatalog] = useState<Catalog>();
  const [plan, setPlan] = useState<Plan>();
  const [requests, setRequests] = useState<Requests>();
  const [expanded, setExpanded] = useState(false);
  const [cursor, setCursor] = useState<string>();
  const [focus, setFocus] = useState<string>();
  // A start the server may or may not have. Only its own id may be sent until that is known.
  const [pending, setPending] = useState<PendingStart | undefined>(() => readPendingStart(owner));
  const settle = (settled: PendingStart, next?: PendingStart) => {
    settlePendingStart(owner, settled, next);
    setPending(next ?? readPendingStart(owner));
  };
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<FactoryTeamCommand["action"] | undefined>("catalog");
  const active = useRef<AbortController | null>(null);
  const send: Send = async (command, refused) => {
    if (active.current) return null;
    const controller = new AbortController();
    active.current = controller;
    setBusy(command.action);
    setError("");
    const query =
      command.action === "history" && pending && !command.before
        ? { ...command, include: pending.command.requestId }
        : command;
    const reply = await request(environmentId, query, controller.signal).catch(() => null);
    if (controller.signal.aborted) return null;
    active.current = null;
    setBusy(undefined);
    if (!reply || reply.error) {
      refused?.(reply?.error);
      if (reply?.error === "denied") {
        setCatalog(undefined);
        setRequests(undefined);
        setPlan(undefined);
        setView("compose");
        setError(gt`Check your access to this project and try again.`);
      } else if (reply?.error === "changed") {
        setError(gt`The team projects changed. Refresh and review them again.`);
      } else if (reply?.error === "disabled") {
        setError(startHoldText(gt, reply.paused));
      } else if (reply?.error === "offline") {
        setError(
          gt`A computer is unavailable. Check that Anduril is open there, an agent is signed in, package file changes are saved in Git, builds are on if the project has an owner, and Factory isn't frozen or draining.`,
        );
      } else {
        setError(
          command.action === "start" || command.action === "stop"
            ? gt`Action unconfirmed. Check progress before trying again.`
            : gt`Could not update team requests. Try again.`,
        );
      }
      return null;
    }
    if (reply.catalog) setCatalog(reply.catalog);
    if (reply.requests) {
      const older = command.action === "history" && command.before;
      if (older) {
        setExpanded(true);
        const merged = new Map(requests?.map((r) => [r.requestId, r]));
        for (const row of reply.requests) merged.set(row.requestId, row);
        setRequests([...merged.values()]);
      } else {
        const fresh = new Map(reply.requests.map((row) => [row.requestId, row]));
        if (expanded)
          for (const row of requests ?? []) {
            if (!fresh.has(row.requestId) && !row.children.some(watching))
              fresh.set(row.requestId, row);
          }
        setRequests([...fresh.values()]);
        if (command.action === "history" && pending && historySettles(pending, reply.requests))
          settle(pending);
      }
      if (older || !expanded) setCursor(reply.nextCursor);
    }
    return reply;
  };
  const start = async (command: StartCommand) => {
    const earlier = pending;
    // Saved before it is sent, because closing the dialog drops the reply.
    const sent = { command, sentAt: Date.now() };
    setPending(sent);
    savePendingStart(owner, sent);
    const reply = await send(command, (error) => {
      // A refusal settles a first try, but says nothing about an earlier one still unaccounted for.
      if (error !== undefined && error !== "unavailable") settle(sent, earlier);
    });
    if (!reply?.requests) return;
    settle(sent);
    setFocus(command.requestId);
    setView("history");
    setPrompt("");
  };

  const load = () => send({ action: "catalog", projectId });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Only an open dialog asks the coordinator to check linked computers.
  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    void request(environmentId, { action: "catalog", projectId }, controller.signal)
      .catch(() => null)
      .then((reply) => {
        if (controller.signal.aborted) return;
        active.current = null;
        setBusy(undefined);
        if (reply?.catalog) setCatalog(reply.catalog);
        else
          setError(
            reply?.error === "denied"
              ? gt`Check your access to this project and try again.`
              : gt`Could not update team requests. Try again.`,
          );
      });
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [environmentId, projectId, gt, request]);

  const history = async (requestId?: string) => {
    setFocus(requestId);
    setView("history");
    await send({ action: "history", projectId });
  };
  const back = () => {
    setError("");
    setView("compose");
  };
  const review = async () => {
    const reply = await send({ action: "plan", projectId, prompt: prompt.trim() });
    if (reply?.plan && reply.catalog) {
      setPlan(reply.plan);
      setView("review");
    }
  };
  const configured = catalog?.targets.some((t) => t.selected);
  const busyNow = !!busy;
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {view === "history"
            ? gt`Request progress`
            : view === "configure"
              ? gt`Team projects`
              : view === "review"
                ? gt`Review assignments`
                : gt`Team request`}
        </DialogTitle>
      </DialogHeader>
      {error && (
        <div
          className="mx-6 mb-3 flex flex-wrap items-center gap-2 text-sm text-destructive"
          role="alert"
        >
          {error}
          <Button
            size="compact"
            variant="outline"
            disabled={busyNow}
            onClick={() => {
              if (view === "history" || pending) {
                void history(pending ? undefined : focus);
              } else {
                back();
                void load();
              }
            }}
          >
            {pending && view !== "history" ? gt`Progress` : gt`Refresh`}
          </Button>
        </div>
      )}
      {view === "history" ? (
        <Progress
          environmentId={environmentId}
          projectId={projectId}
          requests={requests}
          cursor={cursor}
          retry={
            catalog?.canStart && catalog.buildsEnabled && !pending
              ? (row) => {
                  setPrompt(row.prompt);
                  setPlan({
                    method: "suggestions",
                    tasks: row.children
                      .filter((agent) => agent.status === "not-started")
                      .map(({ key, task }) => ({ key, task })),
                  });
                  setView("review");
                }
              : undefined
          }
          focus={focus}
          busy={busyNow}
          send={send}
          back={back}
        />
      ) : view === "configure" && catalog?.admin ? (
        <Configure
          key={catalog.revision}
          environmentId={environmentId}
          projectId={projectId}
          catalog={catalog}
          send={send}
          busy={busyNow}
          back={back}
        />
      ) : view === "review" && plan && catalog ? (
        <Review
          catalog={catalog}
          plan={plan}
          uncertain={pending !== undefined}
          prompt={prompt.trim()}
          busy={busyNow}
          projectId={projectId}
          start={start}
          back={back}
        />
      ) : (
        <>
          <DialogPanel>
            {!catalog && busy && <p role="status">{gt`Checking computers…`}</p>}
            {catalog && (
              <div className="space-y-3 text-sm">
                {pending ? (
                  <>
                    <p role="status">{gt`We could not confirm that your last request started. Check Progress, or select Retry. Retrying won’t start it twice.`}</p>
                    <p className="whitespace-pre-wrap text-muted-foreground wrap-anywhere">
                      {pending.command.prompt}
                    </p>
                  </>
                ) : configured && catalog.canStart ? (
                  <label className="grid gap-2 font-medium">
                    {gt`What would you like to change?`}
                    <Textarea
                      rows={4}
                      maxLength={8000}
                      value={prompt}
                      placeholder={gt`For example, let customers reset their password from the app and the website.`}
                      disabled={busyNow}
                      onChange={(e) => setPrompt(e.target.value)}
                    />
                  </label>
                ) : (
                  <p>
                    {catalog.admin && !configured
                      ? gt`Choose which projects and computers your team can use.`
                      : gt`Ask the project owner to set up team projects and let you submit work.`}
                  </p>
                )}
                {configured && catalog.canStart && !pending && (
                  <p className="text-muted-foreground">
                    {catalog.buildsEnabled
                      ? gt`AI suggestions may incur charges. You review the plan before agents start.`
                      : startHoldText(gt, catalog.paused)}
                  </p>
                )}
                {catalog.admin && (
                  <Button
                    size="sm"
                    variant={configured ? "outline" : "default"}
                    disabled={busyNow}
                    onClick={() => setView("configure")}
                  >
                    <MonitorIcon aria-hidden />
                    {gt`Team projects`}
                  </Button>
                )}
              </div>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button variant="ghost" disabled={busyNow} onClick={() => void history()}>
              <HistoryIcon aria-hidden />
              {gt`Progress`}
            </Button>
            {pending && catalog && (
              <Button disabled={busyNow} onClick={() => void start(pending.command)}>
                {busy === "start" ? gt`Starting…` : gt`Retry`}
              </Button>
            )}
            {configured && catalog?.canStart && !pending && (
              <Button
                disabled={busyNow || !prompt.trim() || !catalog.buildsEnabled}
                onClick={() => void review()}
              >
                {busy === "plan" ? gt`Finding projects…` : gt`Suggest projects`}
              </Button>
            )}
          </DialogFooter>
        </>
      )}
    </>
  );
}

type Actions = { projectId: ProjectId; busy: boolean; send: Send; back: () => void };

function Configure({
  environmentId,
  projectId,
  catalog,
  busy,
  send,
  back,
}: Scope & Actions & { catalog: Catalog }) {
  const gt = useGT();
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  const [linking, setLinking] = useState(false);
  const [selected, setSelected] = useState(
    () => new Set(catalog.targets.filter((t) => t.selected).map((t) => t.id)),
  );
  const [descriptions, setDescriptions] = useState(
    () => new Map(catalog.targets.filter((t) => t.selected).map((t) => [t.key, t.description])),
  );
  const save = async () => {
    const targets = catalog.targets
      .filter((t) => selected.has(t.id))
      .map((t) => ({ id: t.id, description: descriptions.get(t.key)?.trim() ?? "" }));
    const result = await send({ action: "save", projectId, revision: catalog.revision, targets });
    if (result?.catalog) back();
  };
  return (
    <>
      <DialogPanel>
        <p className="text-sm text-muted-foreground">{gt`Everyone who can submit work here can run agents on the projects and computers you select.`}</p>
        {canLink && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => setLinking(true)}>
            <PlusIcon aria-hidden />
            {gt`Link a computer`}
          </Button>
        )}
        {linking && canLink && (
          <Suspense>
            <LinkEnvironmentDialog
              open
              environmentId={environmentId}
              onOpenChange={(open) => {
                setLinking(open);
                if (!open) void send({ action: "catalog", projectId });
              }}
            />
          </Suspense>
        )}
        {selected.size > 500 && <p role="alert">{gt`Select up to 500 project copies.`}</p>}
        {Array.from(byProject(catalog.targets), ([key, copies]) => (
          <fieldset key={key} className="space-y-2 text-sm" disabled={busy}>
            <legend className="mb-2 font-semibold wrap-anywhere">{copies[0]?.title}</legend>
            <div className="flex flex-wrap gap-x-4 gap-y-2">
              {copies.map((t) => (
                <label key={t.id} className="flex items-center gap-2 wrap-anywhere">
                  <Checkbox
                    checked={selected.has(t.id)}
                    onCheckedChange={(checked) =>
                      setSelected((prev) => {
                        const next = new Set(prev);
                        if (checked) next.add(t.id);
                        else next.delete(t.id);
                        return next;
                      })
                    }
                  />
                  {t.computer}
                  {!t.ready && <span className="text-muted-foreground">{gt`Unavailable`}</span>}
                </label>
              ))}
            </div>
            <Input
              aria-label={gt`Description for ${{ project: copies[0]?.title ?? "" }}`}
              placeholder={gt`What does this project do? (optional)`}
              maxLength={500}
              value={descriptions.get(key) ?? ""}
              onChange={(e) => setDescriptions(new Map(descriptions).set(key, e.target.value))}
            />
          </fieldset>
        ))}
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={back}>{gt`Cancel`}</Button>
        <Button
          disabled={busy || selected.size > 500}
          onClick={() => void save()}
        >{gt`Save`}</Button>
      </DialogFooter>
    </>
  );
}

function Review({
  projectId,
  prompt,
  plan,
  catalog,
  busy,
  start,
  back,
  uncertain,
}: Omit<Actions, "send"> & {
  catalog: Catalog;
  prompt: string;
  uncertain: boolean;
  plan: Plan;
  start: (command: StartCommand) => Promise<void>;
}) {
  const gt = useGT();
  const [requestId] = useState(randomUUID);
  const [tasks, setTasks] = useState(() => new Map(plan.tasks.map((t) => [t.key, t.task])));
  const projects = byProject(catalog.targets.filter((t) => t.selected));
  const valid =
    tasks.size > 0 &&
    tasks.size <= 32 &&
    Array.from(tasks).every(
      ([key, task]) =>
        task.trim() && task.length <= 4000 && projects.get(key)?.some((t) => t.ready),
    );
  const command = {
    action: "start",
    projectId,
    requestId,
    prompt,
    revision: catalog.revision,
    tasks: Array.from(tasks, ([key, task]) => ({ key, task: task.trim() })),
  } as const;
  return (
    <>
      <DialogPanel>
        <p className="text-sm whitespace-pre-wrap wrap-anywhere">{prompt}</p>
        {tasks.size > 32 && <p role="alert">{gt`Select up to 32 projects per request.`}</p>}
        {plan.method === "suggestions" && (
          <p className="text-sm text-muted-foreground">{gt`Check the project list and select any missing projects.`}</p>
        )}
        {Array.from(projects, ([key, copies]) => {
          const ready = copies.filter((t) => t.ready).map((t) => t.computer);
          const task = tasks.get(key);
          const title = copies[0]?.title ?? "";
          return (
            <div key={key} className="space-y-2 text-sm">
              <label className="flex items-start gap-2 wrap-anywhere">
                <Checkbox
                  checked={task !== undefined}
                  disabled={busy || uncertain || (!ready.length && task === undefined)}
                  onCheckedChange={(checked) => {
                    const next = new Map(tasks);
                    if (checked)
                      next.set(
                        key,
                        plan.tasks.find((t) => t.key === key)?.task ?? prompt.slice(0, 4000),
                      );
                    else next.delete(key);
                    setTasks(next);
                  }}
                />
                <span>
                  <strong>{title}</strong>
                  <span className="block text-xs text-muted-foreground">
                    {ready.length
                      ? ready.join(" · ")
                      : gt`No computer available. Open Computer setup on a computer with this project to see why.`}
                  </span>
                </span>
              </label>
              {task !== undefined && (
                <Textarea
                  rows={2}
                  size="sm"
                  maxLength={4000}
                  aria-label={gt`Task for ${{ project: title }}`}
                  disabled={busy || uncertain}
                  value={task}
                  onChange={(e) => setTasks(new Map(tasks).set(key, e.target.value))}
                />
              )}
            </div>
          );
        })}
        <p className="text-sm text-muted-foreground">
          {!catalog.buildsEnabled
            ? startHoldText(gt, catalog.paused)
            : gt`One agent per selected project will work in a separate copy. Usage charges may apply. Nothing merges automatically.`}
        </p>
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={back}>{gt`Back`}</Button>
        <Button
          disabled={!valid || busy || !catalog.buildsEnabled || !catalog.canStart}
          onClick={() => void start(command)}
        >
          {busy ? gt`Starting…` : uncertain ? gt`Retry` : gt`Start agents`}
        </Button>
      </DialogFooter>
    </>
  );
}

function startHoldText(gt: ReturnType<typeof useGT>, paused: FactoryTeamPause | undefined) {
  switch (paused) {
    case "freeze":
      return gt`Factory is frozen, so no agents can start. Try again after the freeze is lifted.`;
    case "drain":
      return gt`Factory is draining. Agents already running continue, but no new ones can start. Try again after Factory resumes.`;
    case "unreadable":
      return gt`Anduril could not check whether agents are allowed to start, so none can start now. Try again. If this continues, ask a server administrator.`;
    case undefined:
      return gt`Turn on builds in Project setup before starting agents.`;
  }
}

function activeAgent(agent: Agent) {
  return (
    agent.status === "pending" ||
    agent.status === "launching" ||
    agent.status === "running" ||
    // Its chat is known, so it may still be running on a computer that is asleep.
    (agent.status === "unknown" && agent.threadId !== null)
  );
}

function watching(agent: Agent) {
  return activeAgent(agent) || agent.status === "unknown";
}

function TeamNotice({ notice }: { notice: NonNullable<Agent["notice"]> }) {
  const gt = useGT();
  const relative = useRelativeTimeState(notice.code === "last-checked" ? notice.at : null);
  if (notice.code === "launch-refused")
    return gt`The agent did not start. Check the project and send a new request.`;
  if (notice.code === "check-failed")
    return gt`Could not check this request. Check access and link the computer again. The agent may still be running.`;
  return relative.status === "relative" ? gt`Last checked ${{ time: relative.label }}` : null;
}

function Progress({
  environmentId,
  projectId,
  requests,
  cursor,
  retry,
  focus,
  busy,
  send,
  back,
}: Scope &
  Actions & {
    requests: Requests | undefined;
    cursor: string | undefined;
    retry: ((row: Requests[number]) => void) | undefined;
    focus: string | undefined;
  }) {
  const gt = useGT();
  const refresh = () => send({ action: "history", projectId });
  useLiveRefresh(
    () => {
      if (busy) return false;
      void refresh();
    },
    {
      enabled: requests?.some((r) => r.children.some(watching)) ?? false,
      intervalMs: 10_000,
    },
  );
  const labels = {
    pending: gt`Queued`,
    launching: gt`Starting…`,
    running: gt`Running`,
    completed: gt`Completed`,
    failed: gt`Failed`,
    stopped: gt`Stopped`,
    "not-started": gt`Not started`,
    unknown: gt`Unconfirmed`,
  };
  return (
    <>
      <DialogPanel>
        {!requests && busy && <p role="status">{gt`Loading…`}</p>}
        {requests?.length === 0 && <p>{gt`No requests yet.`}</p>}
        {requests?.map((r) => (
          <details
            key={r.requestId}
            open={r.requestId === (focus ?? requests[0]?.requestId)}
            className="space-y-3 border-b pb-4 text-sm wrap-anywhere"
          >
            <summary className="cursor-pointer font-medium">{r.prompt}</summary>
            {r.children.map((agent) => (
              <div className="space-y-1" key={agent.key}>
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <strong>{agent.title}</strong>
                  <span className="text-xs text-muted-foreground">
                    {agent.computer} · {labels[agent.status]}
                  </span>
                </div>
                <p>{agent.task}</p>
                {(agent.notice || agent.result) && (
                  <p className="whitespace-pre-wrap text-muted-foreground">
                    {agent.notice ? <TeamNotice notice={agent.notice} /> : agent.result}
                  </p>
                )}
                {agent.threadId &&
                  (environmentId === agent.environmentId ? (
                    <Link
                      className="text-info hover:underline"
                      to="/$environmentId/$threadId"
                      params={{ environmentId, threadId: agent.threadId }}
                    >{gt`Open chat`}</Link>
                  ) : (
                    <Link
                      className="text-info hover:underline"
                      to="/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId"
                      params={{
                        viaEnvironmentId: environmentId,
                        linkedEnvironmentId: agent.environmentId,
                        linkedThreadId: agent.threadId,
                      }}
                    >{gt`Open chat`}</Link>
                  ))}
              </div>
            ))}
            {retry && r.children.some((agent) => agent.status === "not-started") && (
              <Button
                disabled={busy}
                size="sm"
                variant="outline"
                onClick={() => retry(r)}
              >{gt`Send again`}</Button>
            )}
            {r.children.some(activeAgent) && (
              <Button
                disabled={busy}
                size="sm"
                variant="destructive-outline"
                onClick={() => void send({ action: "stop", projectId, requestId: r.requestId })}
              >{gt`Stop agents`}</Button>
            )}
          </details>
        ))}
        {cursor && (
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => void send({ action: "history", projectId, before: cursor })}
          >{gt`Load more`}</Button>
        )}
      </DialogPanel>
      <DialogFooter>
        <Button
          disabled={busy}
          variant="outline"
          onClick={() => void refresh()}
        >{gt`Refresh`}</Button>
        <Button disabled={busy} onClick={back}>{gt`Back`}</Button>
      </DialogFooter>
    </>
  );
}

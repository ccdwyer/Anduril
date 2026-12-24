import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ComputerSetupCommand, ComputerSetupResponse } from "@t3tools/contracts/computerSetup";

import { useGT } from "gt-react";
import { CheckCircle2Icon, CircleAlertIcon, ExternalLinkIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { ensureLocalApi } from "../../localApi";
import { useVisibleThreadShells } from "../../state/entities";
import { Button } from "../ui/button";
import { useCanSetUpComputer } from "./ComputerSetupHost";
import { computerSetup } from "./computerSetupApi";

type ProjectCheck = NonNullable<ComputerSetupResponse["project"]>;
type Command = ComputerSetupCommand["action"];

export function useComputerCheck(environmentId: EnvironmentId, projectId?: ProjectId) {
  const canSetUp = useCanSetUpComputer(environmentId);
  const [info, setInfo] = useState<ComputerSetupResponse>();
  const [busy, setBusy] = useState<Command | null>("check");
  const [error, setError] = useState<ComputerSetupResponse["error"] | "browser">();
  const [installer, setInstaller] = useState<ComputerSetupResponse["installer"]>();
  const active = useRef<AbortController | null>(null);
  const checks = info?.webChecks;
  const restarting = !!checks && (checks.restarting ?? checks.saved !== checks.enabled);
  const automatic = checks?.restartPending === true;
  const run = async (command: ComputerSetupCommand) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(command.action);
    setError(undefined);
    const reply: ComputerSetupResponse = await computerSetup(
      environmentId,
      command,
      restarting && command.action === "check"
        ? AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])
        : controller.signal,
    ).catch(() => ({ error: "unavailable" as const }));
    if (controller.signal.aborted) return;
    active.current = null;
    setBusy(null);
    if (command.action === "install-git" && reply.error === "busy") {
      setInstaller("started");
      return;
    }
    setError(
      command.action === "install-browser" && reply.error === "failed" ? "browser" : reply.error,
    );
    if (reply.installer) setInstaller(reply.installer);
    if (reply.tools) {
      setInfo(reply);
      if (reply.tools.git) setInstaller(undefined);
    } else if (reply.webChecks) setInfo((current) => ({ ...current, ...reply }));
  };
  const check = () => run(projectId ? { action: "check", projectId } : { action: "check" });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Probe this computer on opening and discard its results on a change of project.
  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    const request: ComputerSetupCommand = projectId
      ? { action: "check", projectId }
      : { action: "check" };
    void computerSetup(environmentId, request, controller.signal)
      .catch(() => ({ error: "unavailable" as const }))
      .then((reply) => {
        if (controller.signal.aborted) return;
        active.current = null;
        setInfo(reply);
        setError(reply.error);
        setBusy(null);
      });
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [environmentId, projectId]);
  const recheck = useEffectEvent(check);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Follow the saved setting across a restart: closely when the server does it itself, else at the Board readiness cadence.
  useEffect(() => {
    if (!restarting) return;
    const timer = window.setInterval(() => void recheck(), automatic ? 1000 : 10_000);
    return () => window.clearInterval(timer);
  }, [restarting, automatic]);
  return {
    environmentId,
    restarting,
    projectId,
    info,
    check,
    run,
    busy,
    error,
    installer,
    canSetUp,
  };
}
type Check = ReturnType<typeof useComputerCheck>;

function Status({ ok, children }: { ok: boolean; children: ReactNode }) {
  const Icon = ok ? CheckCircle2Icon : CircleAlertIcon;
  return (
    <div className="flex min-w-0 items-center gap-2 text-sm">
      <Icon
        aria-hidden
        className={ok ? "size-4 shrink-0 text-success-foreground" : "size-4 shrink-0 text-warning"}
      />
      <span className="min-w-0 wrap-anywhere">{children}</span>
    </div>
  );
}

function Download({ name, url }: { name: string; url: string }) {
  const gt = useGT();
  const [failed, setFailed] = useState(false);
  return (
    <div>
      <Button
        size="compact"
        variant="outline"
        onClick={async () => {
          try {
            await ensureLocalApi().shell.openExternal(url);
            setFailed(false);
          } catch {
            setFailed(true);
          }
        }}
      >
        {gt`Get ${{ name }}`}
        <ExternalLinkIcon aria-hidden />
      </Button>
      {failed && <p className="select-text text-xs break-all">{url}</p>}
    </div>
  );
}

export function EnableWebChecks({
  setup,
  serverAdmin,
}: {
  serverAdmin: boolean;
  setup: Pick<
    ComputerSetupResponse,
    "webChecksOptIn" | "webChecksCommand" | "webVerifierDisabledBy"
  >;
}) {
  const gt = useGT();
  const reason = setup.webVerifierDisabledBy;
  if (setup.webChecksOptIn && (reason !== "web" || setup.webChecksCommand) && reason !== "both") {
    const command = setup.webChecksCommand;
    if (!command) return <span>{gt`Ask the server administrator to turn on web checks.`}</span>;
    return (
      <span className="text-xs">
        {command.includes(" up --web-checks")
          ? gt`Run this on the server computer. Restarting the background service stops running agent turns.`
          : gt`Stop the server in its terminal, then run this command to turn on web checks.`}
        <code className="mt-1 block select-all wrap-anywhere">{command}</code>
      </span>
    );
  }
  return (
    <span className="text-xs">
      {reason === "web"
        ? gt`A server environment setting turns off web checks.`
        : reason === "both"
          ? gt`Server environment settings turn off all checks and web checks individually.`
          : gt`A server environment setting prevents web checks from starting.`}{" "}
      {serverAdmin ? (
        <>
          {reason !== "all" && gt`Remove ANDURIL_FACTORY_WEB_VERIFIER=0.`}{" "}
          {reason !== "web" && gt`Check ANDURIL_FACTORY and ANDURIL_FACTORY_VERIFIERS_ENABLED.`}{" "}
          {gt`Then restart the server.`}
        </>
      ) : (
        gt`Ask the server administrator to change the setting and restart the server.`
      )}
    </span>
  );
}

export function webToolProblemMessage(tool: string, gt: ReturnType<typeof useGT>) {
  return tool.includes(" ")
    ? gt`Ask the owner to install ${{ tool }} with the project’s version manager, then choose Check again in Computer setup.`
    : gt`This computer couldn’t start ${{ tool }} for web builds. Ask the computer owner to check the installation, then choose Check again in Computer setup.`;
}

export function WebToolProblem({ tool }: { tool: string }) {
  const gt = useGT();
  return <p role="status">{webToolProblemMessage(tool, gt)}</p>;
}

type WebChecks = NonNullable<ComputerSetupResponse["webChecks"]>;

/** The one step that gets the filled button. */
export function nextStep({ info, restarting }: Check, claiming = false) {
  if (!info?.tools) return null;
  if (!info.tools.git) return "git";
  if (restarting || info.webChecks?.enabled === false) return "checks";
  if (claiming) return "owner";
  return info.browserReady === false && info.canInstallBrowser ? "browser" : "packages";
}

function RestartNote({ state, checks }: { state: Check; checks: WebChecks }) {
  const gt = useGT();
  const working = useVisibleThreadShells().filter(
    (thread) => thread.environmentId === state.environmentId && thread.source.activeRunId !== null,
  ).length;
  return (
    <p className="text-xs">
      {checks.managed
        ? gt`The service will restart now. Running agent turns will stop.`
        : checks.desktop
          ? gt`You’ll need to quit and reopen the desktop app. Running agent turns will stop.`
          : checks.restarts
            ? gt`The server will restart now. Running agent turns will stop.`
            : gt`You’ll need to restart the server. Running agent turns will stop.`}
      {working > 0 && (
        <strong className="block font-medium">
          {working === 1
            ? gt`1 chat is working now. It will be interrupted.`
            : gt`${{ count: working }} chats are working now. They will be interrupted.`}
        </strong>
      )}
    </p>
  );
}

function WebChecksSwitch({
  state,
  checks,
  onTurnOn,
}: {
  state: Check;
  onTurnOn: (() => void) | undefined;
  checks: WebChecks;
}) {
  const gt = useGT();
  const [delayed, setDelayed] = useState(false);
  const project = state.projectId ? { projectId: state.projectId } : {};
  const choosesFolder = !checks.building && !!onTurnOn && checks.restarts === true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Offer troubleshooting if the server stays offline.
  useEffect(() => {
    if (!state.restarting) return;
    const timer = window.setTimeout(() => setDelayed(true), 30_000);
    return () => window.clearTimeout(timer);
  }, [state.restarting]);
  if (state.restarting)
    return (
      <div className="space-y-2">
        <p className="font-medium">
          {checks.desktop ? gt`2. Reopen the desktop app` : gt`2. Restart the server`}
        </p>
        <p>
          {checks.managed
            ? checks.restartPending === false
              ? gt`Saved. Restart the background service to apply the change. Leave this page open.`
              : gt`Restart requested. The service will reconnect automatically.`
            : checks.desktop
              ? gt`Saved. Quit and reopen the desktop app to apply the change.`
              : checks.restartPending
                ? gt`Saved. The server is restarting by itself. Leave this page open.`
                : gt`Saved. Stop the server and start it again the way you did before. Leave this page open.`}
        </p>
        <p role="status">{gt`Waiting for the server to come back`}</p>
        {delayed && (
          <p>{gt`Check that the server is running at the same address and that this computer is connected. Then choose Check again.`}</p>
        )}
      </div>
    );
  const failed = checks.failed && (
    <p role="alert" className="text-sm text-destructive">
      {checks.building
        ? gt`The server could not start with the change, so it kept the old setting. The reason is in its terminal.`
        : gt`Building could not be turned on. The reason is in the server’s terminal.`}
    </p>
  );
  if (checks.enabled) return failed;
  return (
    <div className="space-y-2">
      {failed}
      <p className="font-medium">{gt`1. Set up web builds`}</p>
      <p className="text-sm text-muted-foreground">
        {checks.building
          ? gt`Check web builds in a browser before approval. This applies to all projects and does not authorize spending.`
          : gt`Let agents build changes on this server and check web pages in a browser before you approve them. This applies to all projects and does not authorize spending.`}
      </p>
      {!checks.building && (
        <p className="text-sm text-muted-foreground">
          <strong className="font-medium text-foreground">
            {gt`This also changes ordinary chats on this server.`}
          </strong>{" "}
          {gt`Agents will work only with Codex or Claude, will not read your own instructions such as AGENTS.md or CLAUDE.md, and cannot push to Git.`}{" "}
          {checks.desktop ? null : gt`You can turn it off again in Computer setup.`}
        </p>
      )}
      <RestartNote state={state} checks={checks} />
      <Button
        size="compact"
        variant={nextStep(state) === "checks" ? "default" : "outline"}
        disabled={!!state.busy}
        onClick={() => {
          if (choosesFolder) onTurnOn();
          void state.run({ action: "web-checks", enabled: true, ...project });
        }}
      >
        {checks.building
          ? gt`Turn on web checks`
          : choosesFolder
            ? gt`Turn on and choose a folder`
            : gt`Turn on building and web checks`}
      </Button>
    </div>
  );
}

/** Closed and last: turning things off is never the next step. */
export function TurnOffChecks({ state }: { state: Check }) {
  const gt = useGT();
  const checks = state.info?.webChecks;
  if (!checks || state.restarting || !(checks.enabled || checks.canTurnOff)) return null;
  const project = state.projectId ? { projectId: state.projectId } : {};
  return (
    <details className="text-sm">
      <summary className="cursor-pointer text-muted-foreground">
        {!checks.enabled
          ? gt`Building is on`
          : checks.building
            ? gt`Building and web checks are on`
            : gt`Web checks are on`}
      </summary>
      <div className="mt-2 space-y-2">
        {checks.enabled && (
          <>
            <p className="text-muted-foreground">
              {gt`Web checks are on for this server. Turning them off holds builds that need them.`}
            </p>
            <RestartNote state={state} checks={checks} />
            <Button
              size="compact"
              variant="outline"
              disabled={!!state.busy}
              onClick={() => void state.run({ action: "web-checks", enabled: false, ...project })}
            >
              {gt`Turn off web checks`}
            </Button>
          </>
        )}
        {checks.canTurnOff && (
          <div className={checks.enabled ? "space-y-2 border-t pt-2" : "space-y-2"}>
            <p className="text-muted-foreground">
              {gt`Turning off building returns ordinary chats to your own settings. Builds running now are interrupted. Waiting Factory work is held until you turn building on again.`}
            </p>
            {!checks.enabled && <RestartNote state={state} checks={checks} />}
            <Button
              size="compact"
              variant="outline"
              disabled={!!state.busy}
              onClick={() => void state.run({ action: "building-off", ...project })}
            >
              {gt`Turn off building`}
            </Button>
          </div>
        )}
      </div>
    </details>
  );
}

export function ToolCheck({
  state,
  claiming = false,
  onTurnOn,
}: {
  state: Check;
  claiming?: boolean;
  onTurnOn?: () => void;
}) {
  const gt = useGT();
  const { info, installer, busy, run, error } = state;
  const git = info?.tools?.git;
  return (
    <div className="space-y-2 text-sm" aria-live="polite">
      {busy && !state.restarting && (
        <p role="status">
          {busy === "install-browser"
            ? gt`Installing the browser for web checks. This may take a few minutes.`
            : busy === "prepare"
              ? gt`Preparing project files. This may take a few minutes.`
              : busy === "install-git"
                ? gt`Opening the Git installer…`
                : gt`Checking this computer…`}
        </p>
      )}
      {error && !(state.restarting && error === "unavailable") && (
        <p role="alert" className="text-destructive">
          {error === "denied"
            ? gt`Ask the computer administrator to finish setup.`
            : error === "busy"
              ? gt`Setup is already in progress. Check again when it finishes.`
              : error === "changed"
                ? gt`The project files changed. Check again before installing.`
                : error === "restart-folder"
                  ? gt`A folder named “restart” in Anduril’s data folder on the server computer is in the way. Rename it and try again. Nothing was changed.`
                  : error === "browser"
                    ? gt`The browser could not start. Check the internet connection and free space, then try again.`
                    : error === "failed"
                      ? gt`Installation didn’t finish. Check your connection and access to the project’s packages, then try again.`
                      : gt`Could not check this computer. Make sure Anduril is running and try again.`}
        </p>
      )}
      {info?.tools && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Status ok={!!git}>
            {git
              ? gt`Git ${{ version: git }} is installed`
              : gt`Git is needed to make separate working copies.`}
          </Status>
          {!git && !installer && (
            <Button
              size="compact"
              disabled={!!busy}
              onClick={() => void run({ action: "install-git" })}
            >{gt`Install Git`}</Button>
          )}
          {!git && installer && <Download name="Git" url="https://git-scm.com/downloads" />}
        </div>
      )}
      {info?.isolationProblem && <p role="status">{info.isolationProblem}</p>}
      {info?.webToolProblem && <WebToolProblem tool={info.webToolProblem} />}
      {info?.webChecks ? (
        <WebChecksSwitch
          key={String(state.restarting)}
          state={state}
          checks={info.webChecks}
          onTurnOn={onTurnOn}
        />
      ) : info?.webChecksOptIn && !info.webChecksCommand ? (
        claiming ? null : (
          <p className="text-xs">{gt`Ask the server administrator to turn on web checks in Computer setup.`}</p>
        )
      ) : (
        (info?.webVerifierDisabledBy || info?.webChecksOptIn) && (
          <EnableWebChecks setup={info} serverAdmin />
        )
      )}
      {info?.browserReady === false && info.project && (
        <div className="space-y-2">
          <Status
            ok={false}
          >{gt`This computer needs a browser to check web builds before you approve them.`}</Status>
          {state.canSetUp && info.canInstallBrowser ? (
            <Button
              size="compact"
              variant={nextStep(state, claiming) === "browser" ? "default" : "outline"}
              disabled={!!busy}
              onClick={() => {
                if (info.project)
                  void run({ action: "install-browser", projectId: info.project.projectId });
              }}
            >
              {error === "browser" ? gt`Try again` : gt`Install browser`}
            </Button>
          ) : claiming ? null : (
            <p>{gt`Ask the project owner to install it in Computer setup.`}</p>
          )}
        </div>
      )}
      {!git && installer && (
        <p className="text-xs text-muted-foreground">
          {installer === "started"
            ? gt`Finish the installer on this computer, then check again. If nothing opens, use Get Git.`
            : gt`Download Git for this computer, finish the installer and check again.`}
        </p>
      )}
    </div>
  );
}

function DependencyRow({
  item,
  state,
}: {
  item: ProjectCheck["dependencies"][number];
  state: Check;
}) {
  const gt = useGT();
  const tools = state.info?.tools;
  const { manager, kind } = item;
  const name = manager ?? gt`Project packages`;
  const missingNode =
    manager !== "Python" &&
    manager !== "bun" &&
    (!tools?.node || (manager === "npm" && !tools.npm));
  const tool = missingNode
    ? "Node.js"
    : item.requiredVersion
      ? name + " " + item.requiredVersion
      : name;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Status ok={kind === "ready"}>
        {item.setting
          ? gt`Ask the project owner to check ${{ setting: item.setting }} in the Bun settings before trying automatic setup again.`
          : kind === "manager-missing"
            ? gt`Install ${{ name: tool }} on this computer, then check again.`
            : kind === "missing"
              ? gt`${{ name }} dependencies need to be installed.`
              : kind === "ready"
                ? gt`${{ name }} dependencies are installed.`
                : kind === "ambiguous"
                  ? gt`The project has conflicting setup files or an existing environment. Ask the project owner to check them.`
                  : kind === "unsupported"
                    ? gt`Automatic setup is unavailable for this ${{ name }} project. Ask the project owner for help.`
                    : gt`Could not verify the project files. Check that this folder is accessible.`}
      </Status>
      {kind === "manager-missing" &&
        (missingNode ? (
          <Download name="Node.js" url="https://nodejs.org/en/download" />
        ) : manager === "Python" ? (
          <Download name="Python" url="https://www.python.org/downloads/" />
        ) : manager === "pnpm" ? (
          <Download name="pnpm" url="https://pnpm.io/installation" />
        ) : manager === "yarn" ? (
          <Download name="Yarn" url="https://yarnpkg.com/getting-started/install" />
        ) : manager === "bun" ? (
          <Download name="Bun" url="https://bun.sh/docs/installation" />
        ) : null)}
    </div>
  );
}

export function ProjectChecks({
  project,
  state,
  claiming = false,
}: {
  project: ProjectCheck;
  state: Check;
  claiming?: boolean;
}) {
  const gt = useGT();
  const { busy, run } = state;
  const { dependencies, approved, repository, projectId, fingerprint } = project;
  const ready = dependencies.every((item) => item.kind === "ready");
  const supported = dependencies.every((item) => item.kind === "ready" || item.kind === "missing");
  return (
    <div className="space-y-3">
      {(repository === "not-repository" || repository === "no-commit") && (
        <p className="text-sm text-muted-foreground">
          {gt`This folder has no saved version yet. The Board can save a first one in the next step.`}
        </p>
      )}
      {!["no-git", "not-repository", "no-commit"].includes(repository) && (
        <Status ok={repository === "ready"}>
          {repository === "ready"
            ? gt`This folder has a saved Git history.`
            : repository === "unsaved"
              ? gt`Save your package file changes in Git, then check again.`
              : repository === "ignored"
                ? gt`Git ignores one of this project’s package files, so agents’ copies won’t have it. Ask the project owner how to set up this project.`
                : gt`Could not verify the project files. Check that this folder is accessible.`}
        </Status>
      )}
      {dependencies.length === 0 ? (
        <p className="text-xs text-muted-foreground">{gt`No supported package files need installation.`}</p>
      ) : (
        dependencies.map((item, i) => (
          <DependencyRow key={item.manager ?? i} item={item} state={state} />
        ))
      )}
      {!!dependencies.length && supported && (!ready || !approved) && (
        <>
          <p className="text-xs leading-relaxed text-muted-foreground">{gt`Only continue if you trust this project. Anduril will prepare its packages here and copy them into new agent workspaces on this computer.`}</p>
          <Button
            disabled={!!busy}
            size="sm"
            variant={nextStep(state, claiming) === "packages" ? "default" : "outline"}
            onClick={() => void run({ action: "prepare", projectId, fingerprint })}
          >
            {ready ? gt`Use installed packages` : gt`Install dependencies`}
          </Button>
        </>
      )}
      {project.copyEnabled && (
        <Button
          size="compact"
          variant="outline"
          disabled={!!busy}
          onClick={() => void run({ action: "disable", projectId })}
        >{gt`Stop copying packages`}</Button>
      )}
    </div>
  );
}

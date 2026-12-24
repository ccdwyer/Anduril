import { useAtom } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { Link, type RouterHistory, useNavigate, useRouter } from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import {
  createContext,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";

import { useCanSetUpComputer } from "../../components/onboarding/ComputerSetupHost";
import { Button } from "../../components/ui/button";
import { newThreadId, randomUUID } from "../../lib/utils";
import { resolveProjectDefaultProviderModelSelection } from "../../providerInstances";
import { readThreadShell, useServerConfigs } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ConnectAiAccount } from "../workspace/ConnectAiAccount";
import { findUnsentRequest } from "./unsentInput";

const RequestControl = createContext<{
  id: string | undefined;
  primary: ReactNode;
  link: ReactNode;
} | null>(null);

export function StartFactoryRequestLink({
  startRequestId,
  primary = false,
}: {
  startRequestId: string;
  primary?: boolean;
}) {
  const control = useContext(RequestControl);
  if (control?.id !== startRequestId) return null;
  return primary ? control.primary : control.link;
}

function RequestPointer({
  anchor,
  label,
  children,
}: {
  anchor: RefObject<HTMLButtonElement | null>;
  label: string;
  children: ReactNode;
}) {
  const gt = useGT();
  const [visible, setVisible] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The keyboard can shrink the visual viewport without changing the layout viewport.
  useEffect(() => {
    const button = anchor.current;
    if (!button) return;
    const viewport = window.visualViewport;
    let inView = false;
    const update = () => {
      const rect = button.getBoundingClientRect();
      setVisible(
        inView &&
          (!viewport ||
            (rect.top >= viewport.offsetTop &&
              rect.bottom <= viewport.offsetTop + viewport.height &&
              rect.left >= viewport.offsetLeft &&
              rect.right <= viewport.offsetLeft + viewport.width)),
      );
    };
    const observer = new IntersectionObserver(
      ([entry]) => {
        inView = entry?.intersectionRatio === 1;
        update();
      },
      { threshold: 1 },
    );
    observer.observe(button);
    viewport?.addEventListener("resize", update);
    viewport?.addEventListener("scroll", update);
    return () => {
      observer.disconnect();
      viewport?.removeEventListener("resize", update);
      viewport?.removeEventListener("scroll", update);
    };
  }, [anchor]);
  return visible ? (
    <span>{gt`Choose “${{ action: label }}” above to describe a change and review the plan before work starts.`}</span>
  ) : (
    children
  );
}

const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isDispatchRefusal = Schema.is(OrchestrationDispatchCommandError);

type RequestAttempt = {
  command: Parameters<typeof threadEnvironment.create.run>[1];
  busy: boolean;
  /** Set when the server answered with a refusal, so retrying alone will not help. */
  refusal?: string;
};

// Project navigation remounts the whole workspace. Keep unconfirmed commands in this tab.
const requestAttempts = Atom.family((_history: RouterHistory) =>
  Atom.make(new Map<string, RequestAttempt>()).pipe(Atom.keepAlive),
);

// A reload loses the atom. Session storage keeps the unconfirmed command for this tab only.
const storageKey = (key: string) => `factory-new-request:${key}`;

function storeCommand(key: string, command: RequestAttempt["command"] | null) {
  try {
    if (command) window.sessionStorage.setItem(storageKey(key), JSON.stringify(command));
    else window.sessionStorage.removeItem(storageKey(key));
  } catch {
    // Unavailable storage still retries within this page.
  }
}

function storedAttempt(
  key: string,
  environmentId: string,
  projectId: string,
): RequestAttempt | undefined {
  try {
    const command = JSON.parse(window.sessionStorage.getItem(storageKey(key)) ?? "null");
    if (
      command?.environmentId === environmentId &&
      command.input?.projectId === projectId &&
      typeof command.input.threadId === "string" &&
      typeof command.input.commandId === "string" &&
      typeof command.input.modelSelection === "object"
    )
      return { command: command as RequestAttempt["command"], busy: false };
  } catch {
    // A missing or malformed entry starts a new request.
  }
  return undefined;
}

export function StartFactoryRequest({
  project,
  actorId,
  startRequestId,
  onSetupClose,
  children,
}: {
  startRequestId?: string | undefined;
  onSetupClose?: () => void;
  children?: ReactNode;
  project: EnvironmentProject;
  actorId: string | undefined;
}) {
  const gt = useGT();
  const { environmentId, id: projectId } = project;
  const navigate = useNavigate();
  const canCreate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const readOnly = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const canSetUp = useCanSetUpComputer(environmentId);
  const create = useOrchestrationCommand(threadEnvironment.create, { reportFailure: false });
  const settings = useServerConfigs().get(environmentId)?.settings;
  const providers = useEnvironmentProviders().get(environmentId);
  const [attempts, setAttempts] = useAtom(requestAttempts(useRouter().history));
  const key = JSON.stringify([environmentId, projectId, actorId]);
  const attempt = attempts.get(key) ?? storedAttempt(key, environmentId, projectId);
  const busy = attempt?.busy ?? false;
  const retry = attempt?.command;
  const modelSelection =
    retry?.input.modelSelection ??
    (settings &&
      (resolveProjectSettings(settings, projectId, project).settings.defaultModelSelection ??
        resolveProjectDefaultProviderModelSelection(providers ?? [], settings, projectId)));
  const button = useRef<HTMLButtonElement>(null);

  const render = (primary: ReactNode, link: ReactNode = primary) =>
    children === undefined ? (
      primary
    ) : (
      <RequestControl value={{ id: startRequestId, primary, link }}>{children}</RequestControl>
    );

  if (!actorId)
    return render(
      null,
      <span>{gt`Permission check unavailable. Refresh or contact the server administrator.`}</span>,
    );
  if (!canCreate)
    return render(
      <span className="text-xs" role="status">
        {readOnly
          ? gt`This is a read-only connection. Ask the administrator for permission to operate.`
          : gt`Checking access…`}
      </span>,
    );
  if (!modelSelection && settings && canSetUp) {
    const connect = (
      <ConnectAiAccount
        size="compact"
        environmentId={environmentId}
        projectId={projectId}
        onClose={onSetupClose}
      />
    );
    return render(
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs wrap-anywhere">
        <span role="status">{gt`No AI account is ready for new requests.`}</span>
        {connect}
      </div>,
      connect,
    );
  }
  if (!modelSelection) {
    const providerSettings = (
      <Link
        to="/settings/providers"
        search={{ environmentId }}
        className="text-xs text-info underline"
      >
        {gt`Enable a provider in Settings`}
      </Link>
    );
    return render(
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs wrap-anywhere">
        <span role="status">
          {settings
            ? gt`No chat model is available for new requests. Ask the server administrator to enable one.`
            : gt`Provider list unavailable. Refresh or contact the server administrator.`}
        </span>
        {providerSettings}
      </div>,
      providerSettings,
    );
  }
  const start = async () => {
    if (busy) return;
    const open = (threadId: ThreadId) =>
      navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
        hash: "factory-plan-change",
      });
    const unsent =
      !retry &&
      findUnsentRequest(
        environmentId,
        projectId,
        actorId,
        (id) =>
          readThreadShell(scopeThreadRef(environmentId, ThreadId.make(id)))?.archivedAt === null,
      );
    if (unsent) {
      await open(ThreadId.make(unsent));
      return;
    }
    const source = button.current;
    // A lost response must retry the same empty chat without sending a provider turn.
    const command =
      retry ??
      ({
        environmentId,
        input: {
          commandId: CommandId.make(randomUUID()),
          threadId: newThreadId(),
          projectId,
          title: gt`New request`,
          modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        },
      } as const);
    setAttempts((prior) => new Map(prior).set(key, { command, busy: true }));
    storeCommand(key, command);
    let opened = false;
    let refusal: string | undefined;
    try {
      const result = await create(command);
      const error: unknown = AsyncResult.isFailure(result)
        ? Option.getOrNull(Cause.findErrorOption(result.cause))
        : null;
      if (isAuthorizationError(error))
        refusal = gt`This connection cannot start chats. Ask the administrator for permission to operate.`;
      else if (isDispatchRefusal(error)) {
        const reason: string = error.message;
        refusal = gt`The server refused the new chat: ${reason} If this keeps happening, tell the server administrator.`;
      }
      if (source && source === button.current && AsyncResult.isSuccess(result)) {
        await open(command.input.threadId);
        opened = true;
      }
    } catch {
      // The server may already have created this chat.
    }
    setAttempts((prior) => {
      const next = new Map(prior);
      if (opened) next.delete(key);
      else next.set(key, { command, busy: false, ...(refusal ? { refusal } : {}) });
      return next;
    });
    if (opened) storeCommand(key, null);
  };
  const label = busy ? gt`Starting…` : retry ? gt`Resume request` : gt`New request`;
  return render(
    <div className="flex flex-wrap items-center justify-end gap-2">
      {retry && !busy && (
        <span role="alert" className="text-xs">
          {attempt?.refusal ?? gt`Could not open the request. Try again to resume the same chat.`}
        </span>
      )}
      <span className="hidden text-xs group-has-[[data-setup-required='']]/workspace:inline">{gt`You can write it now. The build starts when setup is finished.`}</span>
      <Button
        key={actorId}
        ref={button}
        size="compact"
        disabled={busy}
        onClick={() => void start()}
      >
        {label}
      </Button>
    </div>,
    <RequestPointer key={actorId} anchor={button} label={label}>
      <Button size="compact" variant="link" disabled={busy} onClick={() => void start()}>
        {label}
      </Button>
    </RequestPointer>,
  );
}

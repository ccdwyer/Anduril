import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type FactoryRequestId,
  type ProjectId,
  type ProjectPrincipal,
  type ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { part, plural, useGT } from "gt-react";
import { useId, useRef, useState } from "react";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { useEnvironmentQuery } from "../state/query";
import { useEnvironmentScope } from "../state/session";
import {
  canDecide,
  FactoryActivityPanel,
  useFactoryRequestActivity,
} from "./activity/FactoryActivityPanel";
import { FactoryB2Slot } from "./b2/FactoryB2Slot";
import { FactoryC1Slot } from "./c1/FactoryC1Slot";
import { FactoryC2Slot } from "./c2/FactoryC2Slot";
import { RequestCollaboration } from "./collaboration/RequestCollaboration";
import { factoryDecisionEnvironment } from "./decisions/decisionRpc";
import { FactoryESlot } from "./e/FactoryESlot";
import { factoryExecutionEnvironment } from "./execution/executionRpc";
import { factoryRolesEnvironment } from "./fleet/fleetRpc";
import { FactoryFSlot } from "./f/FactoryFSlot";
import { FactoryIdeationSlot } from "./ideation/FactoryIdeationSlot";
import { FactoryLiveViewingSlot } from "./liveViewing/FactoryLiveViewingSlot";
import type { FactoryComposerConnection } from "./steering/FactoryComposerSlot";
import { ChatProjectSetup, FactoryEntry } from "./workspace/FactoryEntry";

interface Props {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  projectName: string;
  requestId: FactoryRequestId;
  activeThreadId: ThreadId;
  principal: ProjectPrincipal;
  composerConnection: FactoryComposerConnection | "checking" | null;
  planning: boolean;
  offline: boolean;
}

export function FactoryChatTools(props: Props) {
  const gt = useGT();
  const { environmentId, projectId, requestId, principal, composerConnection } = props;
  const scope = { environmentId, projectId, requestId };
  const id = useId();
  const [saved, save] = useLocalStorage("factory.chat.tools", false, Schema.Boolean);
  const [direct, setDirect] = useState(props.planning);
  const open = saved || direct;
  const panel = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const writable = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const roles = principal.rolesByProject[projectId] ?? [];
  const owner = roles.includes("owner");
  const canPlan = owner || roles.includes("pm");
  const activity = useFactoryRequestActivity({ environmentId, requestId, waitForBinding: true });
  const projection = activity.error ? null : activity.data?.projection;
  const snapshot =
    composerConnection && composerConnection !== "checking" ? composerConnection.snapshot : null;
  const work = !!projection?.cursor || !!snapshot?.active;
  const input = { environmentId, input: { requestId } };
  const runs = useEnvironmentQuery(work ? factoryExecutionEnvironment.getCorrelation(input) : null);
  const run = runs.error ? null : runs.data?.correlation;
  const status = run?.projectId === projectId && run.requestId === requestId ? run.status : null;
  const decisions = useEnvironmentQuery(
    work ? factoryDecisionEnvironment.listForRequest(input) : null,
  );
  const pending = decisions.error
    ? []
    : (decisions.data?.decisions.filter(
        (d) => d.state === "open" && d.project === projectId && d.requestId === requestId,
      ) ?? []);
  const access = useEnvironmentQuery(
    pending.length
      ? factoryRolesEnvironment.listProjectMembers({
          environmentId,
          input: { projectId, readinessFor: principal.actorId },
        })
      : null,
  );
  const setup = access.error ? null : access.data?.readiness;
  const approve =
    setup?.projectId === projectId &&
    setup.actorId === principal.actorId &&
    (access.data?.requestAccess?.approve ?? setup.actions?.deliverPr) === "allowed";
  const mine = pending.filter((d) => writable && (!d.build || approve) && canDecide(principal, d));
  const blocked = Object.values(projection?.blocked ?? {});
  const waiting = Object.values(projection?.needsYou ?? {});
  const limit = status === "budget_exceeded";
  const stopped =
    limit ||
    status === "failed" ||
    status === "cancelled" ||
    status === "timed_out" ||
    blocked.length > 0 ||
    !!snapshot?.stopHolds.some((h) => h.state !== "released") ||
    !!snapshot?.failedStops.length;
  const checking =
    status === "verifying" ||
    status === "checking" ||
    Object.values(projection?.openWaits ?? {}).some(
      (wait) => wait.waitClass === "test_run" || wait.waitClass === "lint",
    );
  const running =
    checking ||
    !!snapshot?.active ||
    !!Object.keys(projection?.activeTurns ?? {}).length ||
    status === "running";
  const target = snapshot?.targets.find((t) => t.role === "child") ?? snapshot?.targets[0];
  const show = (selector?: string) => {
    setDirect(true);
    requestAnimationFrame(() => {
      const root = panel.current;
      if (!root) return;
      const element = (selector && root.querySelector<HTMLElement>(selector)) || root;
      const details = element.closest("details");
      if (details) details.open = true;
      if (element.getAttribute("aria-expanded") === "false") element.click();
      if (selector === '[data-testid="factory-org-toggle-panels"]') {
        requestAnimationFrame(() =>
          root.querySelector<HTMLButtonElement>('[data-testid="org-tab-budgets"]')?.click(),
        );
      }
      if (element.tabIndex < 0 && !element.hasAttribute("tabindex")) element.tabIndex = -1;
      element.focus({ preventScroll: true });
      element.scrollIntoView({ block: "nearest" });
    });
  };
  const summary = (step?: { id: string; label: string; responsible?: string | undefined }) => {
    const count =
      Number(stopped) + Math.max(waiting.length, pending.length) + Number(running) + Number(!!step);
    const more = count - 1;
    const action = (label: string, selector?: string) => (
      <button
        type="button"
        className="text-left text-info underline wrap-anywhere"
        onClick={() => show(selector)}
      >
        {label}
      </button>
    );
    const review = action(gt`Review build`, '[data-testid="factory-review-build"]');
    const problem = limit ? gt`Budget exceeded` : (blocked[0] ?? gt`Build stopped`);
    const next = props.offline ? (
      gt`You are offline`
    ) : activity.error ? (
      gt`Live updates unavailable`
    ) : stopped && writable && (owner || (!limit && roles.includes("pm"))) ? (
      <>
        {problem} ·{" "}
        {limit
          ? action(gt`Budgets & Outcomes`, '[data-testid="factory-org-toggle-panels"]')
          : review}
      </>
    ) : mine.length ? (
      <>
        {mine[0]?.build ? gt`A build is ready` : mine[0]?.title} · {review}
      </>
    ) : stopped ? (
      <>
        {problem} · {gt`Project owner`}
      </>
    ) : pending.length ? (
      <>{gt`Waiting on the assigned approver: ${{ detail: pending[0]?.title ?? "" }}`}</>
    ) : waiting.length ? (
      <>
        {waiting[0]} {action(gt`View progress`)}
      </>
    ) : running ? (
      <>
        {checking ? gt`Checking` : gt`Building`}
        {target && target.label !== "Factory builder" && <> · {target.label}</>} ·{" "}
        {action(gt`View progress`, '[data-testid="factory-activity-panel"]')}
      </>
    ) : step ? (
      !step.id ? (
        step.label
      ) : step.responsible || !writable ? (
        <>
          {step.label} · {step.responsible ?? gt`Project owner`}
        </>
      ) : (
        <>
          {gt`Project setup`} · {action(gt`Next: ${{ step: step.label }}`, "#" + step.id)}
        </>
      )
    ) : canPlan && writable ? (
      <>
        {gt`Ready to build`} ·{" "}
        {action(gt`Plan a change`, '[data-testid="factory-ideation-toggle"]')}
      </>
    ) : (
      gt`Ask a project owner for intake access.`
    );
    return (
      <span className="min-w-0 wrap-anywhere" role="status">
        {next}
        {more > 0 && (
          <>
            {" "}
            ·{" "}
            {action(
              gt`${plural(
                { more },
                {
                  one: part`${{ more }} more`,
                  other: part`${{ more }} more`,
                },
              )}`,
            )}
          </>
        )}
      </span>
    );
  };
  return (
    <div className="min-w-0 text-xs">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-1">
        {!open &&
          (canPlan ? (
            <ChatProjectSetup
              environmentId={environmentId}
              projectId={projectId}
              actorId={principal.actorId}
              compact={summary}
            />
          ) : (
            summary()
          ))}
        <button
          type="button"
          ref={toggle}
          aria-controls={id}
          aria-expanded={open}
          className="text-left font-medium text-muted-foreground hover:text-foreground"
          onClick={() => {
            setDirect(false);
            save(!open);
            toggle.current?.focus();
          }}
        >
          {gt`More factory tools`} <span aria-hidden="true">{open ? "▴" : "▾"}</span>
        </button>
      </div>
      <div id={id} ref={panel} hidden={!open} tabIndex={-1} className="space-y-2 pb-2">
        <FactoryEntry {...scope} />
        <FactoryActivityPanel environmentId={environmentId} requestId={requestId} waitForBinding />
        <FactoryB2Slot
          {...scope}
          activeThreadId={props.activeThreadId}
          composerConnection={composerConnection}
        />
        <FactoryIdeationSlot {...scope} />
        <FactoryC2Slot {...scope} />
        <FactoryC1Slot {...scope} />
        <div className="space-y-2 border-t pt-2">
          <h3 className="font-medium">{gt`Team and settings`}</h3>
          <RequestCollaboration {...scope} expectedActorId={principal.actorId} />
          <FactoryLiveViewingSlot {...scope} />
          <FactoryESlot
            environmentId={environmentId}
            projectId={projectId}
            requestId={requestId}
            projectName={props.projectName}
          />
          <FactoryFSlot environmentId={environmentId} projectId={projectId} />
        </div>
      </div>
    </div>
  );
}

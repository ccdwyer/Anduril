import * as Schema from "effect/Schema";
import { useNavigate } from "@tanstack/react-router";
import { factoryRolesEnvironment } from "../../factory/fleet/fleetRpc";
import { factoryLocation } from "../../factory/workspace/factoryLocation";
import { useEnvironmentQuery } from "../../state/query";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRolesError } from "@t3tools/contracts/factoryRoles";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { environmentProvidersIgnoringCheckedAtAtom } from "../../state/server";
import { useProjects } from "../../state/entities";
import { useEnvironmentIdentities } from "../../state/environments";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogPopup,
  DialogPanel,
  DialogTitle,
  DialogHeader,
  DialogFooter,
  DialogDescription,
} from "../ui/dialog";
import { ComputerAgents } from "./WelcomePage";
import {
  nextStep,
  ProjectChecks,
  ToolCheck,
  TurnOffChecks,
  useComputerCheck,
} from "./ComputerChecks";

const isRolesError = Schema.is(FactoryRolesError);

type SetupProps = {
  environmentId: EnvironmentId;
  projectId?: ProjectId;
  onlyIfNeeded?: boolean;
  close: () => void;
};
export default function ComputerSetupDialog({
  environmentId,
  projectId,
  onlyIfNeeded,
  close,
}: SetupProps) {
  const [selected, select] = useState(projectId);
  const projects = useProjects().filter(
    (p) => p.environmentId === environmentId && !p.archivedAt && !p.isScratch,
  );
  const current = selected ?? projects[0]?.id;
  const label = useEnvironmentIdentities().find((e) => e.environmentId === environmentId)?.label;
  return (
    <Checklist
      key={current}
      environmentId={environmentId}
      current={current}
      projects={projects}
      label={label}
      select={select}
      close={close}
      onlyIfNeeded={onlyIfNeeded}
    />
  );
}

export function Checklist({
  environmentId,
  current,
  projects,
  label,
  select,
  close,
  onlyIfNeeded,
}: {
  environmentId: EnvironmentId;
  current: ProjectId | undefined;
  projects: readonly { id: ProjectId; title: string; workspaceRoot: string }[];
  label: string | undefined;
  select: (id: ProjectId) => void;
  close: () => void;
  onlyIfNeeded?: boolean | undefined;
}) {
  const gt = useGT();
  const state = useComputerCheck(environmentId, current);
  const { info, busy } = state;
  const providers = useAtomValue(environmentProvidersIgnoringCheckedAtAtom(environmentId));
  const [refreshCount, setRefreshCount] = useState(0);
  const signedIn = JSON.stringify([
    refreshCount,
    providers
      ?.filter((p) => p.enabled && p.installed && p.auth.status === "authenticated")
      .map((p) => [p.instanceId, p.status, p.models.length]),
  ]);
  const [agentsCurrent, setAgentsCurrent] = useState(true);
  const [checkedAgents, setCheckedAgents] = useState(signedIn);
  const refresh = useEffectEvent(state.check);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Recheck server eligibility when agent sign-in or discovery finishes, after any pending install.
  useEffect(() => {
    if (!agentsCurrent || busy || checkedAgents === signedIn) return;
    if (current) void refresh().then(() => setCheckedAgents(signedIn));
  }, [signedIn, busy, current, agentsCurrent, checkedAgents]);
  const project = info?.project;
  const navigate = useNavigate();
  const access = useEnvironmentQuery(
    current && state.canSetUp ? factoryRolesEnvironment.whoami({ environmentId, input: {} }) : null,
  );
  const failure = access.failure;
  const claiming =
    !!current &&
    state.canSetUp &&
    isRolesError(failure) &&
    failure.reason === "not_found" &&
    !failure.signInRequired &&
    failure.initialOwnerRequired === true &&
    failure.initialOwnerClaim === true;
  const changing =
    busy === "install-browser" ||
    busy === "web-checks" ||
    busy === "building-off" ||
    busy === "prepare" ||
    busy === "install-git" ||
    busy === "disable";
  const ready =
    !claiming &&
    !!project &&
    !busy &&
    !state.error &&
    project.repository === "ready" &&
    agentsCurrent &&
    checkedAgents === signedIn &&
    info.webChecks?.building !== false &&
    !state.restarting &&
    !info.webChecksOptIn &&
    !info.webVerifierDisabledBy &&
    !info.isolationProblem &&
    !info.webToolProblem &&
    info.browserReady !== false &&
    info.agentReady &&
    (!project.dependencies.length ||
      (project.approved && project.dependencies.every((d) => d.kind === "ready")));
  const [shown, setShown] = useState(!onlyIfNeeded);
  const settled = !busy && (!!info || !!state.error) && checkedAgents === signedIn;
  if (!shown && settled && !ready) setShown(true);
  const finished = !shown && settled && ready;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Close the host's dialog once the first check finds nothing left to do.
  useEffect(() => {
    if (finished) close();
  }, [finished, close]);
  if (!shown) return null;
  const ownerNext = nextStep(state, claiming) === "owner";
  const ownership = claiming && !state.restarting && (
    <div className="space-y-2 text-sm">
      <p className="font-medium">{gt`4. Confirm ownership on the Board`}</p>
      <p>{gt`Review what the first owner can do, then confirm the repository. The Board then shows the next step.`}</p>
      <Button
        size="sm"
        variant={ownerNext ? "default" : "outline"}
        disabled={!!busy}
        onClick={async () => {
          await navigate({
            ...factoryLocation(environmentId, current),
            hash: "finish-computer-setup",
          });
          close();
        }}
      >{gt`Continue to ownership`}</Button>
    </div>
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !changing) close();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{gt`Computer setup`}</DialogTitle>
          <DialogDescription>
            {label
              ? gt`Check what ${{ computer: label }} needs to work on your project.`
              : gt`Check the tools and agents on this computer.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            {ownerNext && ownership}
            <ToolCheck state={state} claiming={claiming} />
            {!ownerNext && ownership}
            <div className="space-y-3 border-y py-4">
              {projects.length > 0 ? (
                <label className="flex min-w-0 items-center gap-2 text-sm font-medium">
                  {gt`Project`}
                  <select
                    className="min-w-0 flex-1 truncate rounded-md border bg-background px-2 py-1.5 text-sm font-normal"
                    disabled={changing}
                    value={current ?? ""}
                    onChange={(event) => {
                      const found = projects.find((p) => p.id === event.currentTarget.value);
                      if (found) select(found.id);
                    }}
                  >
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {projects.some((other) => other.id !== p.id && other.title === p.title)
                          ? p.title + " · " + p.workspaceRoot
                          : p.title}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <p className="text-sm">{gt`Add a project folder to check its dependencies.`}</p>
              )}
              {project && <ProjectChecks state={state} project={project} claiming={claiming} />}
            </div>
            <ComputerAgents
              environmentId={environmentId}
              onCurrent={(current) => {
                if (current) setRefreshCount((count) => count + 1);
                setAgentsCurrent(current);
              }}
            />
            {ready && (
              <p
                role="status"
                className="text-sm font-medium text-success-foreground"
              >{gt`This computer is ready for this project.`}</p>
            )}
            <TurnOffChecks state={state} />
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button
            size="sm"
            disabled={!!busy}
            variant="outline"
            onClick={() => void state.check()}
          >{gt`Check again`}</Button>
          <Button
            size="sm"
            disabled={changing}
            variant={ready ? "default" : "outline"}
            onClick={close}
          >
            {ready ? gt`Done` : gt`Close`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

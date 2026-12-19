import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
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
import { ProjectChecks, ToolCheck, useComputerCheck } from "./ComputerChecks";

type SetupProps = { environmentId: EnvironmentId; projectId?: ProjectId; close: () => void };
export default function ComputerSetupDialog({ environmentId, projectId, close }: SetupProps) {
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
}: {
  environmentId: EnvironmentId;
  current: ProjectId | undefined;
  projects: readonly { id: ProjectId; title: string; workspaceRoot: string }[];
  label: string | undefined;
  select: (id: ProjectId) => void;
  close: () => void;
}) {
  const gt = useGT();
  const state = useComputerCheck(environmentId, current);
  const { info, busy } = state;
  const providers = useAtomValue(environmentProvidersIgnoringCheckedAtAtom(environmentId));
  const signedIn = JSON.stringify(
    providers
      ?.filter((p) => p.enabled && p.installed && p.auth.status === "authenticated")
      .map((p) => [p.instanceId, p.status, p.models.length]),
  );
  const previous = useRef(signedIn);
  const refresh = useEffectEvent(state.check);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Recheck server eligibility when agent sign-in or discovery finishes, after any pending install.
  useEffect(() => {
    if (busy || previous.current === signedIn) return;
    previous.current = signedIn;
    if (current) void refresh();
  }, [signedIn, busy, current]);
  const project = info?.project;
  const changing = busy === "prepare" || busy === "install-git" || busy === "disable";
  const ready =
    !!project &&
    !busy &&
    !state.error &&
    project.repository === "ready" &&
    info.agentReady &&
    (!project.dependencies.length ||
      (project.approved && project.dependencies.every((d) => d.kind === "ready")));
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
            <ToolCheck state={state} />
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
              {project && <ProjectChecks state={state} project={project} />}
            </div>
            <ComputerAgents environmentId={environmentId} />
            {ready && (
              <p
                role="status"
                className="text-sm font-medium text-success-foreground"
              >{gt`This computer is ready for this project.`}</p>
            )}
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

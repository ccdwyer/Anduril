import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ChevronRightIcon, FactoryIcon } from "lucide-react";
import { isElectron } from "../../env";
import { factoryLocation } from "../../factory/workspace/factoryLocation";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { useProjects } from "../../state/entities";
import { useConnectedEnvironmentIds, useEnvironments } from "../../state/environments";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { SidebarInset } from "../ui/sidebar";

export function FactoryProjects({ env, invalid }: { env: string | undefined; invalid: boolean }) {
  const gt = useGT();
  const projects = useProjects();
  const connected = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const groups = environments.flatMap(({ environmentId, label }) => {
    if ((env !== undefined && environmentId !== env) || !connected.includes(environmentId))
      return [];
    const options = projects.filter(
      (p) => p.environmentId === environmentId && !p.archivedAt && !p.isScratch,
    );
    if (!options.length) return [];
    const titles = new Set<string>();
    const repeated = new Set<string>();
    for (const p of options) {
      if (titles.has(p.title)) repeated.add(p.title);
      titles.add(p.title);
    }
    return [{ environmentId, label, options, repeated }];
  });
  return (
    <SidebarInset {...workspaceAreaProps("workflows", 1)} className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <Link
          to="/workflows"
          search={env ? { env } : {}}
          className="text-sm text-muted-foreground hover:underline [-webkit-app-region:no-drag]"
        >
          <T>Workflows</T>
        </Link>
        <span aria-hidden className="text-muted-foreground">
          /
        </span>
        <h1 className="flex items-center gap-2 text-sm font-semibold">
          <FactoryIcon aria-hidden className="size-4 text-info" />
          <T>Factory</T>
        </h1>
      </WorkspacePageHeader>
      <div className="min-h-0 flex-1 overflow-auto scrollbar-gutter-both">
        <div className="mx-auto max-w-2xl space-y-5 p-5 sm:p-8">
          {invalid && (
            <p role="alert" className="rounded-md border p-3 text-sm">
              <T>This Factory link is incomplete or invalid. Choose a project to continue.</T>
            </p>
          )}
          <div className="space-y-1">
            <h2 className="text-lg font-semibold">
              <T>Choose a Factory project</T>
            </h2>
            <p className="text-sm text-muted-foreground">
              <T>Open a board to track work items, inspect runs, or manage workflows.</T>
            </p>
          </div>
          {groups.length === 0 && (
            <p
              role="status"
              className="text-sm"
            >{gt`No projects available. Connect an environment and open a project from the sidebar.`}</p>
          )}
          {groups.map(({ environmentId, label, options, repeated }) => (
            <section key={environmentId} className="space-y-2">
              <h3 className="text-sm font-medium wrap-anywhere">
                {label}{" "}
                <span className="text-xs font-normal text-muted-foreground">{environmentId}</span>
              </h3>
              <ul className="divide-y rounded-lg border bg-card">
                {options.map((p) => (
                  <li key={p.id}>
                    <Link
                      {...factoryLocation(environmentId, p.id)}
                      className="flex items-center justify-between gap-3 rounded-md px-4 py-3 text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <span className="wrap-anywhere">
                        {p.title}{" "}
                        {repeated.has(p.title) && (
                          <span className="ml-2 text-xs text-muted-foreground">{p.id}</span>
                        )}
                      </span>
                      <ChevronRightIcon
                        aria-hidden
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {env && (
            <Link
              to="/workflows"
              search={{ factory: "projects" }}
              className="inline-block text-sm underline"
            >
              <T>Show projects in all environments</T>
            </Link>
          )}
        </div>
      </div>
    </SidebarInset>
  );
}

import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FactoryPluginsSetBuildsInput } from "@t3tools/contracts/factoryPlugins";
import type { FactoryRolesListProjectMembersResult } from "@t3tools/contracts/factoryRoles";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { useContext, useId, useState } from "react";
import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import { saveBuilds } from "./connectionRpc";

type Setup = NonNullable<FactoryRolesListProjectMembersResult["readiness"]>;

/**
 * Builds need a server administrator's permission and the project owner's switch. Someone who is both
 * does it in one click. A server setting, when present, decides instead.
 */
export function BuildsSetup({
  environmentId,
  setup,
  owner,
  serverAdmin,
  refresh,
}: {
  environmentId: EnvironmentId;
  setup: Setup;
  owner: boolean;
  serverAdmin: boolean;
  refresh: (saved?: boolean) => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const [status, setStatus] = useState<"idle" | "saving" | "failed">("idle");
  const switchId = useId();
  const on = setup.execution;
  const serverAllowed = setup.executionServerAllowed === true;

  const save = async (input: FactoryPluginsSetBuildsInput) => {
    if (status === "saving") return;
    setStatus("saving");
    let saved = false;
    try {
      saved = AsyncResult.isSuccess(await saveBuilds(registry, environmentId, input));
    } catch {
      // Reported below; the refresh shows whatever was saved.
    }
    setStatus(saved ? "idle" : "failed");
    refresh(saved);
  };
  const toggle = (enabled: boolean) =>
    save({
      scope: "project",
      projectId: setup.projectId,
      enabled,
      expectedUpdatedAtMs: setup.executionUpdatedAtMs ?? null,
      ...(enabled && !serverAllowed
        ? {
            allowServer: true as const,
            expectedServerUpdatedAtMs: setup.executionServerUpdatedAtMs ?? null,
          }
        : {}),
    });
  const allowServer = (allowed: boolean) =>
    save({
      scope: "server",
      projectId: setup.projectId,
      allowed,
      expectedUpdatedAtMs: setup.executionServerUpdatedAtMs ?? null,
    });
  const failed = status === "failed" && (
    <span role="alert">{gt`Couldn't change the switch. Someone may have just changed it. Check it above and try again.`}</span>
  );

  if (setup.executionUnreadable)
    return (
      <span>{gt`Builds are off because the server setting couldn't be read. Ask a server administrator to check it.`}</span>
    );

  if (setup.executionPinned)
    return (
      <span>
        {on
          ? gt`Switched on for every project by the server setting`
          : gt`Switched off for every project by the server setting`}{" "}
        <code>ANDURIL_FACTORY_EXECUTION_ENABLED</code>
        {serverAdmin
          ? gt`. Remove it to let each project owner decide; the switches they saved apply again.`
          : "."}
      </span>
    );

  const stopAllowing = serverAdmin && serverAllowed && (
    <Button
      size="compact"
      variant="ghost"
      className="self-start"
      disabled={status === "saving"}
      onClick={() => void allowServer(false)}
    >{gt`Stop allowing builds on this server`}</Button>
  );

  if (!owner)
    return (
      <div className="flex min-w-0 flex-col gap-1">
        {serverAdmin && !serverAllowed ? (
          <>
            <span>{gt`A project owner switches builds on once this server allows them.`}</span>
            <Button
              size="compact"
              variant="outline"
              className="self-start"
              disabled={status === "saving"}
              onClick={() => void allowServer(true)}
            >{gt`Allow builds on this server`}</Button>
          </>
        ) : (
          <span>
            {on
              ? gt`On`
              : serverAllowed
                ? gt`Ask a project owner to switch builds on.`
                : gt`Ask a server administrator to allow builds on this server.`}
          </span>
        )}
        {stopAllowing}
        {failed}
      </div>
    );
  if (!serverAllowed && !serverAdmin)
    return <span>{gt`Ask a server administrator to allow builds on this server.`}</span>;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex items-center gap-2">
        <Switch
          id={switchId}
          size="sm"
          checked={on}
          disabled={status === "saving"}
          onCheckedChange={(checked) => void toggle(checked)}
        />
        <label htmlFor={switchId}>{on ? gt`On` : gt`Off`}</label>
      </div>
      {!serverAllowed && <span>{gt`Switching on also allows builds on this server.`}</span>}
      {stopAllowing}
      {failed}
    </div>
  );
}

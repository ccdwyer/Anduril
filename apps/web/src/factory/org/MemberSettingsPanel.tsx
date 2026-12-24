import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { useState } from "react";
import { Button } from "../../components/ui/button";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useServerConfigs } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { memberName } from "./memberName";
import {
  type MemberSettings,
  type MemberChange,
  requestMemberSettings,
  useMemberSettings,
} from "./memberSettings";

interface Props {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  members?: ReadonlyArray<Pick<MemberSettings["members"][number], "actorId" | "displayName">>;
}
export function MemberSettingsPanel(props: Props) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <details
      className="rounded-lg border border-border bg-card p-2 text-xs"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="cursor-pointer font-medium">{gt`My setup agent and usage`}</summary>
      {open ? (
        <Editor key={JSON.stringify([props.environmentId, props.projectId])} {...props} />
      ) : null}
    </details>
  );
}

function matchesChange(data: MemberSettings, change: MemberChange) {
  if (change.action === "cap") {
    return (
      data.members.find((member) => member.actorId === change.actorId)?.maxCostUsd ===
      change.maxCostUsd
    );
  }
  const actual = data[change.action];
  return change.selection === null
    ? actual === null
    : actual?.instanceId === change.selection.instanceId && actual.model === change.selection.model;
}

function Editor(props: Props) {
  const rosterKey = JSON.stringify(props.members?.map((m) => [m.actorId, m.displayName]));
  const settings = useMemberSettings(props.environmentId, props.projectId, true, rosterKey);
  return (
    <MemberEditor
      key={settings.accessKey}
      {...props}
      data={settings.data}
      refresh={settings.refresh}
    />
  );
}

function MemberEditor({
  environmentId,
  projectId,
  data,
  refresh,
}: Props & Pick<ReturnType<typeof useMemberSettings>, "data" | "refresh">) {
  const gt = useGT();
  const providers = useEnvironmentProviders().get(environmentId) ?? [];
  const config = useServerConfigs().get(environmentId);
  const entries = config ? providerInstanceEntriesFor(providers, config.settings, projectId) : [];
  const choices = entries
    .filter((e) => e.enabled && e.isAvailable)
    .flatMap((e) =>
      e.models.map((m) => ({
        instanceId: e.instanceId,
        model: m.slug,
        label: e.displayName + " · " + m.slug,
      })),
    );
  const [limits, setLimits] = useState<ReadonlyMap<string, { base: number | null; value: string }>>(
    new Map(),
  );
  function discard(id: string) {
    setLimits((previous) => {
      const next = new Map(previous);
      next.delete(id);
      return next;
    });
  }
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<MemberChange | "unconfirmed" | null>(null);
  if (data === undefined) return <p role="status">{gt`Loading member settings…`}</p>;
  if (!data)
    return (
      <p role="alert">
        {gt`Could not verify project access.`}{" "}
        <Button size="xs" onClick={refresh}>{gt`Retry`}</Button>
      </p>
    );
  if (limits.size > 0) {
    const active = new Set<string>(data.members.map((m) => m.actorId));
    if ([...limits.keys()].some((id) => !active.has(id))) {
      setLimits(new Map([...limits].filter(([id]) => active.has(id))));
    }
  }
  const save = async (change: MemberChange) => {
    if (busy) return;
    setBusy(true);
    setReceipt(null);
    try {
      const result = await requestMemberSettings(environmentId, projectId, change, data.actorId);
      const confirmed = matchesChange(result, change);
      if (confirmed && change.action === "cap") discard(change.actorId);
      setReceipt(confirmed ? change : "unconfirmed");
    } catch {
      setReceipt("unconfirmed");
      refresh();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-3 pt-3">
      <p className="text-muted-foreground">{gt`For new workflow setup chats, your choice overrides the shared project default. Provider accounts are managed separately.`}</p>
      {(["personal", "shared", "organization"] as const).map((action) => {
        const active = data[action];
        const index = choices.findIndex(
          (c) => c.instanceId === active?.instanceId && c.model === active.model,
        );
        if (action === "organization" && !data.canManageOrganization && !active) return null;
        if (
          (action === "shared" && !data.canManage) ||
          (action === "organization" && !data.canManageOrganization)
        )
          return (
            <p key={action}>
              {action === "organization" ? gt`Organization default` : gt`Project default`} ·{" "}
              {active
                ? active.instanceId + " · " + active.model
                : data.organization
                  ? gt`Use organization default`
                  : gt`Use project settings`}
            </p>
          );
        return (
          <label key={action} className="flex flex-wrap items-center gap-2">
            {action === "personal"
              ? gt`My agent`
              : action === "organization"
                ? gt`Organization agent for all projects on this server`
                : gt`Shared project agent`}
            <select
              className="max-w-full rounded border border-border bg-background p-1"
              disabled={busy}
              value={active ? String(index) : ""}
              onChange={(e) => {
                const choice = e.target.value === "" ? null : choices[Number(e.target.value)];
                void save({
                  action,
                  selection: choice ? { instanceId: choice.instanceId, model: choice.model } : null,
                });
              }}
            >
              <option value="">
                {action === "personal"
                  ? gt`Use shared default`
                  : action === "shared" && data.organization
                    ? gt`Use organization default`
                    : gt`Use project settings`}
              </option>
              {active && index === -1 ? (
                <option disabled value="-1">
                  {active.instanceId} · {active.model} ({gt`Unavailable`})
                </option>
              ) : null}
              {choices.map((c, i) => (
                <option key={JSON.stringify([c.instanceId, c.model])} value={i}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
        );
      })}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>{gt`Metered workflow turns`}</strong>
        <Button variant="outline" size="xs" disabled={busy} onClick={refresh}>{gt`Refresh`}</Button>
      </div>
      <p className="text-muted-foreground">{gt`Totals cover this project’s metered workflow history, including estimates. A turn may exceed a limit. Later turns are blocked. Blank means no member cap and zero pauses dispatch.`}</p>
      {data.members.map((m) => {
        const draft = limits.get(m.actorId);
        const stale = draft !== undefined && draft.base !== m.maxCostUsd;
        return (
          <form
            key={m.actorId}
            className="flex flex-wrap items-center gap-2 rounded border border-border p-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (stale || !data.canManage) return;
              const raw = new FormData(e.currentTarget).get("limit");
              if (typeof raw === "string")
                void save({
                  action: "cap",
                  actorId: m.actorId,
                  expectedMaxCostUsd: m.maxCostUsd,
                  maxCostUsd: raw === "" ? null : Number(raw),
                });
            }}
          >
            <div className="min-w-0 flex-1 break-words">
              <strong>{memberName(m, gt)}</strong> · {m.actorId}
              <p>
                {m.turns} {gt`turns`} · {gt`USD`} {m.spentUsd.toFixed(4)} · {m.pending}{" "}
                {gt`pending`}
              </p>
            </div>
            {data.canManage ? (
              <>
                <label>
                  {gt`Limit in USD`}{" "}
                  <input
                    aria-label={gt`Limit for ${m.actorId} in USD`}
                    className="w-24 rounded border border-border bg-background p-1"
                    type="number"
                    min="0"
                    max="1000000000"
                    step="any"
                    name="limit"
                    onChange={(event) => {
                      const value = event.currentTarget.value;
                      setReceipt(null);
                      if (value === String(m.maxCostUsd ?? "")) discard(m.actorId);
                      else
                        setLimits((previous) =>
                          new Map(previous).set(m.actorId, { base: m.maxCostUsd, value }),
                        );
                    }}
                    value={draft?.value ?? m.maxCostUsd ?? ""}
                    disabled={busy || stale}
                  />
                </label>
                {draft && (
                  <>
                    {stale ? (
                      <span role="alert">
                        {gt`The server policy changed. Discard this draft to load the latest rules.`}{" "}
                        {m.maxCostUsd === null
                          ? gt`No member limit`
                          : gt`Limit in USD` + " " + m.maxCostUsd}
                      </span>
                    ) : (
                      <span>{gt`Unsaved changes`}</span>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={busy}
                      onClick={() => discard(m.actorId)}
                    >{gt`Discard changes`}</Button>
                  </>
                )}
                <Button type="submit" size="xs" disabled={busy || stale}>{gt`Save limit`}</Button>
              </>
            ) : (
              <span>
                {m.maxCostUsd === null
                  ? gt`No member limit`
                  : gt`Limit in USD` + " " + m.maxCostUsd}
              </span>
            )}
          </form>
        );
      })}
      {receipt && (
        <p role="status">
          {receipt !== "unconfirmed" && matchesChange(data, receipt)
            ? gt`Saved.`
            : gt`Save unconfirmed. Refresh to check access and current values.`}
        </p>
      )}
    </div>
  );
}

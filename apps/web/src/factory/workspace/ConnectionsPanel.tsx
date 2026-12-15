import { RemoteChecks } from "./RemoteChecks";
import { FactoryC1Panels } from "../fleet/FactoryC1Panels";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  FACTORY_NOTIFICATIONS_PLUGIN,
  TrimmedNonEmptyString,
  type EnvironmentId,
  type ProjectId,
  type ProjectPrincipal,
  type PluginManifest,
  type PluginProjectBinding,
  type FactoryPluginsBindProjectInput,
  type IntakeCursorState,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { ArrowDownLeftIcon, ArrowUpRightIcon, RefreshCwIcon } from "lucide-react";
import { useContext, useState } from "react";

import { useDeadlinePassed } from "../../hooks/useDeadline";
import { Button } from "../../components/ui/button";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import {
  createIntakeCursorsQuery,
  factoryIntakeEnvironment,
  triggerIntakePollNow,
} from "../intake/intakeRpc";
import { createConnectionsQuery, connectionQueries, saveConnection } from "./connectionRpc";
import { NotificationEditor } from "./NotificationEditor";

interface Scope {
  environmentId: EnvironmentId;
  projectId: ProjectId;
}
const sentry = "factory.intake.sentry";
const bugsnag = "factory.intake.bugsnag";
const field =
  "mt-1 block w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground";
const shell = "rounded-xl border border-border bg-card p-4";
const displayName = (plugin: string) =>
  plugin === sentry ? "Sentry" : plugin === bugsnag ? "Bugsnag" : plugin;

function WebhookInstructions({
  pluginName,
  projectId,
  paused,
}: {
  pluginName: string;
  projectId: ProjectId;
  paused: boolean;
}) {
  const gt = useGT();
  const path = `/api/factory/intake/webhooks/${encodeURIComponent(pluginName)}/${encodeURIComponent(projectId)}`;
  return (
    <div className="space-y-2 rounded-md bg-muted p-3 text-xs">
      <p>{gt`Use the Factory server’s HTTPS address with this path.`}</p>
      <code className="block break-all">POST {path}</code>
      <p>
        {pluginName === sentry
          ? gt`Sentry-Hook-Signature must contain the hex HMAC-SHA256 of the raw body.`
          : gt`Bugsnag-Integrity must contain sha256= followed by the hex HMAC-SHA256 of the raw body.`}
      </p>
      {paused && (
        <p>{gt`Send a signed sample with X-Factory-Intake-Test: 1. Check matchedCount in the response. Zero means no matching incident. This creates no work and does not test the polling token.`}</p>
      )}
    </div>
  );
}

export function ConnectionsPanel(props: Scope) {
  const gt = useGT();
  const actor = useEnvironmentQuery(
    factoryRolesEnvironment.whoami({ environmentId: props.environmentId, input: {} }),
  );
  const principal = actor.data?.principal;
  if (
    actor.error ||
    !principal ||
    (!principal.globalOperator && !principal.rolesByProject[props.projectId]?.length)
  ) {
    return (
      <div className="space-y-3 p-4 text-sm">
        {actor.error ? (
          <p role="alert">{actor.error}</p>
        ) : (
          <p role="status">
            {principal
              ? gt`Ask a project owner for Factory access or choose another project.`
              : gt`Checking project membership…`}
          </p>
        )}
        <Button size="compact" variant="outline" onClick={actor.refresh}>{gt`Refresh`}</Button>
      </div>
    );
  }
  return (
    <Connections
      key={JSON.stringify([props.environmentId, props.projectId, principal.actorId])}
      {...props}
      principal={principal}
      refreshActor={actor.refresh}
    />
  );
}

function Connections({
  environmentId,
  projectId,
  principal,
  refreshActor,
}: Scope & {
  principal: ProjectPrincipal;
  refreshActor: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const roles = principal.rolesByProject[projectId] ?? [];
  const admin = principal.globalOperator || roles.includes("operator") || roles.includes("owner");
  const allowed = useAtomValue(connectionQueries.save.permissionAtom(environmentId));
  const [list] = useState(createConnectionsQuery);
  const [listCursors] = useState(createIntakeCursorsQuery);
  const input = { projectId };
  const intake = useEnvironmentQuery(list({ environmentId, input: { projectId, kind: "intake" } }));
  const actions = useEnvironmentQuery(
    list({ environmentId, input: { projectId, kind: "action" } }),
  );
  const cursors = useEnvironmentQuery(listCursors({ environmentId, input }));
  const [editing, setEditing] = useState<{
    plugin: PluginManifest;
    binding?: PluginProjectBinding;
  } | null>(null);
  const [savedSources, setSavedSources] = useState<Record<string, PluginProjectBinding>>({});
  const [message, setMessage] = useState("");
  const registry = useContext(RegistryContext);
  const refresh = () => {
    refreshActor();
    intake.refresh();
    actions.refresh();
    cursors.refresh();
  };
  const sourcePlugins = intake.error
    ? []
    : (intake.data?.plugins.filter(
        (p) => p.kind === "intake" && [sentry, bugsnag].includes(p.name),
      ) ?? []);
  const outbound = actions.data?.bindings.find(
    (b) => b.projectId === projectId && b.pluginName === FACTORY_NOTIFICATIONS_PLUGIN,
  );
  const canWrite = admin && allowed;
  const save = async (command: FactoryPluginsBindProjectInput) => {
    if (!canWrite || command.projectId !== projectId)
      throw new Error(gt`Project operator access is required.`);
    const result = await saveConnection(registry, environmentId, command);
    if (!AsyncResult.isSuccess(result))
      throw new Error(
        AsyncResult.isFailure(result)
          ? formatEnvironmentQueryError(result.cause, m)
          : gt`Could not save the connection.`,
      );
    refresh();
    const { binding } = result.value;
    if (
      binding.projectId !== command.projectId ||
      binding.pluginName !== command.pluginName ||
      (command.enabled !== undefined && binding.enabled !== command.enabled) ||
      (command.expectedUpdatedAtMs != null && binding.updatedAtMs <= command.expectedUpdatedAtMs)
    ) {
      throw new Error(gt`Save unconfirmed. Refresh and check the connection before retrying.`);
    }
    return binding;
  };
  return (
    <div
      data-testid="factory-connections"
      className="mx-auto w-full max-w-5xl space-y-5 p-4 text-sm sm:p-6"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">{gt`Connections`}</h2>
          <p className="mt-1 text-xs text-muted-foreground">{gt`Turn incidents into work and route workflow updates to your team.`}</p>
        </div>
        <Button size="compact" variant="outline" onClick={refresh}>
          <RefreshCwIcon />
          {gt`Refresh`}
        </Button>
      </div>
      <section id="factory-workers" className="space-y-3">
        <h3 className="font-medium">{gt`Workers`}</h3>
        <FactoryC1Panels environmentId={environmentId} projectId={projectId} />
      </section>
      <RemoteChecks
        environmentId={environmentId}
        projectId={projectId}
        actorId={principal.actorId}
      />
      {!canWrite && (
        <p className="text-xs text-muted-foreground">{gt`Read only. A project owner or operator can configure connections.`}</p>
      )}
      <section className="space-y-3">
        <h3 className="flex items-center gap-2 font-medium">
          <ArrowDownLeftIcon className="size-4 text-info" />
          {gt`Intake sources`}
        </h3>
        {intake.error ? (
          <p role="alert">{intake.error}</p>
        ) : !intake.data ? (
          <p>{gt`Loading sources…`}</p>
        ) : !sourcePlugins.length ? (
          <p>{gt`No compatible intake plugins are registered on this server.`}</p>
        ) : null}
        {cursors.error && <p role="alert">{cursors.error}</p>}
        {message && !intake.error && (
          <p role="status" className="text-xs">
            {message}
          </p>
        )}
        <div className="grid gap-3 md:grid-cols-2">
          {sourcePlugins.map((plugin) => {
            const remote = intake.data?.bindings.find(
              (b) => b.projectId === projectId && b.pluginName === plugin.name,
            );
            const saved = savedSources[plugin.name];
            const binding =
              saved && (!remote || saved.updatedAtMs > remote.updatedAtMs) ? saved : remote;
            const cursor = cursors.data?.cursors.find(
              (c) => c.projectId === projectId && c.pluginName === plugin.name,
            );
            return (
              <SourceCard
                key={JSON.stringify([plugin.name, binding?.updatedAtMs])}
                plugin={plugin}
                environmentId={environmentId}
                projectId={projectId}
                binding={binding}
                cursor={cursor}
                healthAvailable={!!cursors.data && !cursors.error}
                canEdit={canWrite && !editing && !intake.error}
                onEdit={() => {
                  setMessage("");
                  setEditing({ plugin, ...(binding ? { binding } : {}) });
                }}
                onRefresh={refresh}
              />
            );
          })}
        </div>
        {editing && canWrite && !intake.error && (
          <SourceWizard
            key={editing.plugin.name}
            projectId={projectId}
            plugin={editing.plugin}
            binding={editing.binding}
            prefix={intake.data?.intakeSecretPrefix ?? ""}
            onCancel={() => setEditing(null)}
            onSave={async (command) => {
              const saved = await save(command);
              setSavedSources((previous) => ({ ...previous, [saved.pluginName]: saved }));
              setEditing(null);
              setMessage(
                saved.enabled
                  ? gt`Source enabled. Check the first poll to confirm access.`
                  : gt`Configuration saved with intake paused.`,
              );
            }}
          />
        )}
      </section>
      <section className="space-y-3">
        <h3 className="flex items-center gap-2 font-medium">
          <ArrowUpRightIcon className="size-4 text-info" />
          {gt`Outbound notifications`}
        </h3>
        {actions.error ? (
          <p role="alert">{actions.error}</p>
        ) : !actions.data ? (
          <p>{gt`Loading destinations…`}</p>
        ) : !actions.data.plugins.some((p) => p.name === FACTORY_NOTIFICATIONS_PLUGIN) ? (
          <p>{gt`Workflow notifications are unavailable on this server.`}</p>
        ) : (
          <NotificationEditor
            projectId={projectId}
            data={actions.data}
            binding={outbound}
            canEdit={canWrite}
            onSave={save}
          />
        )}
      </section>
    </div>
  );
}

function SourceCard({
  plugin,
  projectId,
  environmentId,
  binding,
  cursor,
  healthAvailable,
  canEdit,
  onEdit,
  onRefresh,
}: Scope & {
  plugin: PluginManifest;
  binding: PluginProjectBinding | undefined;
  healthAvailable: boolean;
  cursor: IntakeCursorState | undefined;
  canEdit: boolean;
  onEdit: () => void;
  onRefresh: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const canPoll = useAtomValue(
    factoryIntakeEnvironment.triggerPollNow.permissionAtom(environmentId),
  );
  const webhook =
    binding?.secretBindings[
      plugin.name === sentry ? "SENTRY_CLIENT_SECRET" : "BUGSNAG_WEBHOOK_SECRET"
    ];
  const [receipt, setReceipt] =
    useState<Pick<IntakeCursorState, "lastPolledAtMs" | "rateLimitResetAtMs">>();
  const lastPoll = Math.max(cursor?.lastPolledAtMs ?? -1, receipt?.lastPolledAtMs ?? -1);
  const deadline =
    Math.max(cursor?.rateLimitResetAtMs ?? 0, receipt?.rateLimitResetAtMs ?? 0) || null;
  const passed = useDeadlinePassed(deadline);
  const rateLimited = deadline !== null && !passed;
  const [polling, setPolling] = useState(false);
  const [notice, setNotice] = useState("");
  const poll = async () => {
    if (!canPoll || !canEdit || !binding?.enabled || polling || rateLimited) return;
    setNotice("");
    setPolling(true);
    try {
      const result = await triggerIntakePollNow(registry, environmentId, {
        projectId,
        pluginName: plugin.name,
      });
      if (AsyncResult.isSuccess(result)) {
        const { ingestedCount, deduplicatedCount } = result.value;
        if (
          result.value.cursor.projectId !== projectId ||
          result.value.cursor.pluginName !== plugin.name
        ) {
          setNotice(gt`Poll unconfirmed. Refresh to check this source before retrying.`);
          return;
        }
        const { lastPolledAtMs, rateLimitResetAtMs } = result.value.cursor;
        setReceipt({ lastPolledAtMs, rateLimitResetAtMs });
        setNotice(gt`${ingestedCount} new · ${deduplicatedCount} duplicates`);
      } else
        setNotice(
          AsyncResult.isFailure(result)
            ? formatEnvironmentQueryError(result.cause, m)
            : gt`Polling failed.`,
        );
    } catch {
      setNotice(gt`Polling failed. Refresh before retrying.`);
    } finally {
      setPolling(false);
      onRefresh();
    }
  };
  return (
    <div className={shell} data-testid={plugin.name}>
      <div className="flex items-center justify-between gap-2">
        <strong>{displayName(plugin.name)}</strong>
        <span
          className={binding?.enabled ? "text-xs text-success" : "text-xs text-muted-foreground"}
        >
          {binding?.enabled ? gt`Enabled` : binding ? gt`Paused` : gt`Not connected`}
        </span>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        {plugin.name === sentry ? gt`New and regressed issues` : gt`New and reopened errors`}
      </p>
      {binding && (
        <div className="mt-3 space-y-2 text-xs">
          <p className="break-all font-medium">
            {plugin.name === sentry
              ? [binding.config.organizationSlug, binding.config.projectSlug]
                  .map((value) => String(value ?? ""))
                  .join("/")
              : String(binding.config.bugsnagProjectId ?? projectId)}
          </p>
          <p>{webhook ? gt`Polling and signed webhooks` : gt`Polling only`}</p>
          {!healthAvailable ? (
            <p>{gt`Poll history unavailable. Refresh to retry.`}</p>
          ) : (
            <>
              <p>
                {lastPoll >= 0
                  ? gt`Last poll · ${new Date(lastPoll).toLocaleString()}`
                  : gt`No poll recorded`}
              </p>
              {binding.enabled && lastPoll < binding.updatedAtMs && (
                <p className="text-muted-foreground">{gt`No poll recorded for this configuration. Poll now can start work.`}</p>
              )}
            </>
          )}
          {binding.enabled &&
            rateLimited &&
            (healthAvailable || deadline === receipt?.rateLimitResetAtMs) && (
              <p className="text-warning">{gt`Poll limit · retry after ${new Date(deadline).toLocaleString()}`}</p>
            )}
          {!binding.enabled && (
            <p className="text-muted-foreground">{gt`Automatic intake is off. Enable to poll and create work.`}</p>
          )}
          {webhook && (
            <details>
              <summary className="cursor-pointer font-medium">
                {binding.enabled ? gt`Webhook setup` : gt`Test a signed webhook`}
              </summary>
              <WebhookInstructions
                pluginName={plugin.name}
                projectId={projectId}
                paused={!binding.enabled}
              />
            </details>
          )}
        </div>
      )}
      <div className="mt-4 flex flex-wrap gap-2">
        <Button size="compact" variant="outline" disabled={!canEdit || polling} onClick={onEdit}>
          {binding ? gt`Configure` : gt`Connect`}
        </Button>
        {binding?.enabled && (
          <Button
            size="compact"
            variant="outline"
            disabled={!canPoll || !canEdit || polling || rateLimited}
            onClick={poll}
          >
            {polling ? gt`Polling…` : gt`Poll now`}
          </Button>
        )}
      </div>
      {notice && (
        <p role="status" className="mt-2 text-xs">
          {notice}
        </p>
      )}
    </div>
  );
}

function SourceWizard({
  plugin,
  projectId,
  prefix,
  binding,
  onCancel,
  onSave,
}: {
  plugin: PluginManifest;
  projectId: ProjectId;
  prefix: string;
  binding: PluginProjectBinding | undefined;
  onCancel: () => void;
  onSave: (input: FactoryPluginsBindProjectInput) => Promise<void>;
}) {
  const gt = useGT();
  const isSentry = plugin.name === sentry;

  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [enabled, setEnabled] = useState(binding?.enabled ?? false);
  const [config, setConfig] = useState(() => ({ ...binding?.config }));
  const [refs, setRefs] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      plugin.secretNames.map((key) => [
        key,
        binding?.secretBindings[key] ?? (prefix && key.endsWith("_AUTH_TOKEN") ? prefix + key : ""),
      ]),
    ),
  );
  const fields = isSentry
    ? ([
        ["organizationSlug", gt`Organization slug`],
        ["projectSlug", gt`Project slug`],
        ["query", gt`Search query (optional)`],
      ] as const)
    : ([["bugsnagProjectId", gt`Bugsnag project ID`]] as const);
  const normalized = { ...config };
  for (const [name] of fields) {
    if (typeof config[name] === "string") normalized[name] = config[name].trim();
  }
  const validSource = fields.every(([name]) => {
    const value = String(normalized[name] ?? "");
    return name === "query" || (/^[a-zA-Z0-9._-]+$/.test(value) && value !== "." && value !== "..");
  });
  const configuredRefs = Object.values(refs)
    .map((ref) => ref.trim())
    .filter(Boolean);
  const distinct = new Set(configuredRefs).size === configuredRefs.length;
  const validRefs =
    distinct &&
    plugin.secretNames.every((name) => {
      const ref = refs[name]?.trim() ?? "";
      return !ref
        ? !name.endsWith("_AUTH_TOKEN")
        : /^FACTORY_INTAKE_[A-Z0-9_]+$/.test(ref) &&
            ((prefix !== "" &&
              ref.startsWith(prefix) &&
              ref.length > prefix.length &&
              ref[prefix.length] !== "_") ||
              binding?.secretBindings[name] === ref);
    });
  const save = async () => {
    if (!validSource || !validRefs || busy) return;
    setBusy(true);
    setError("");
    try {
      await onSave({
        projectId,
        pluginName: plugin.name,
        enabled,
        expectedUpdatedAtMs: binding?.updatedAtMs ?? null,
        config: normalized,
        secretBindings: Object.fromEntries(
          Object.entries(refs)
            .filter(([, ref]) => ref.trim())
            .map(([key, ref]) => [key, TrimmedNonEmptyString.make(ref.trim())]),
        ),
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt`Could not save this source.`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={shell} data-testid="source-wizard">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <strong>{displayName(plugin.name)}</strong>
        <ol className="flex gap-3 text-xs">
          {[gt`Source`, gt`Secrets`, gt`Review`].map((title, i) => (
            <li
              key={title}
              aria-current={i === step ? "step" : undefined}
              className={i === step ? "font-medium text-foreground" : "text-muted-foreground"}
            >
              {i + 1} · {title}
            </li>
          ))}
        </ol>
      </div>
      {step === 0 ? (
        <div className="grid gap-3 sm:grid-cols-2">
          {!validSource && (
            <p className="text-xs text-muted-foreground sm:col-span-2">{gt`Enter the required identifiers using letters, numbers, dots, underscores or hyphens. A single or double dot is invalid.`}</p>
          )}
          {fields.map(([name, label]) => (
            <label key={name} className="text-xs">
              {label}
              <input
                className={field}
                autoComplete="off"
                value={String(config[name] ?? "")}
                placeholder={name === "query" ? "is:unresolved" : ""}
                onChange={(e) => setConfig({ ...config, [name]: e.target.value })}
              />
            </label>
          ))}
        </div>
      ) : step === 1 ? (
        <div className="space-y-3 text-xs">
          <p>{gt`Use server environment variable names only. Leave the webhook field empty for polling only.`}</p>
          {plugin.secretNames.map((name) => (
            <label key={name} className="block">
              {name}
              <input
                autoComplete="off"
                className={field + " font-mono"}
                placeholder={prefix + name}
                value={refs[name] ?? ""}
                onChange={(e) => setRefs({ ...refs, [name]: e.target.value })}
              />
            </label>
          ))}
          {!distinct ? (
            <p role="alert">{gt`Use separate variables for polling and webhook signing.`}</p>
          ) : (
            !validRefs && (
              <p role="alert">{gt`Enter a project-scoped variable name for the polling token and each configured webhook secret.`}</p>
            )
          )}
        </div>
      ) : (
        <div className="space-y-3 text-xs">
          <p>{gt`Incoming issues are routed through the project intake workflow.`}</p>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
            {fields.map(([name, label]) => (
              <div key={name} className="contents">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="break-all">{String(normalized[name] || gt`Default`)}</dd>
              </div>
            ))}
          </dl>
          {Object.entries(refs).some(([key, ref]) => !key.endsWith("_AUTH_TOKEN") && ref.trim()) ? (
            <WebhookInstructions pluginName={plugin.name} projectId={projectId} paused={!enabled} />
          ) : (
            <p>{gt`Polling only. Webhooks are off.`}</p>
          )}
          {!enabled && (
            <p>{gt`Saving paused does not contact the provider or verify the polling token.`}</p>
          )}
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={enabled}
              disabled={busy}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            {gt`Enable automatic intake. Matching incidents can start workflow runs.`}
          </label>
        </div>
      )}
      {error && (
        <p className="mt-2 text-xs text-destructive" role="alert">
          {error}
        </p>
      )}
      <div className="mt-4 flex justify-end gap-2">
        <Button
          size="compact"
          variant="outline"
          disabled={busy}
          onClick={onCancel}
        >{gt`Cancel`}</Button>
        {step > 0 && (
          <Button
            size="compact"
            variant="outline"
            disabled={busy}
            onClick={() => setStep(step - 1)}
          >{gt`Back`}</Button>
        )}
        {step < 2 ? (
          <Button
            size="compact"
            disabled={step === 0 ? !validSource : !validRefs}
            onClick={() => setStep(step + 1)}
          >{gt`Continue`}</Button>
        ) : (
          <Button size="compact" disabled={busy} onClick={save}>
            {enabled ? gt`Save and enable` : gt`Save paused`}
          </Button>
        )}
      </div>
    </div>
  );
}

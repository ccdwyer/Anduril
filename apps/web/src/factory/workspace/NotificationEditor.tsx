import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_NOTIFICATIONS_PLUGIN,
  NotificationRule,
  type FactoryPluginsBindProjectInput,
  type FactoryPluginsListResult,
  type PluginProjectBinding,
} from "@t3tools/contracts/factoryPlugins";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useState } from "react";
import { randomUUID } from "../../lib/utils";
import { Button } from "../../components/ui/button";

interface Props {
  projectId: ProjectId;
  data: FactoryPluginsListResult;
  binding: PluginProjectBinding | undefined;
  canEdit: boolean;
  onSave: (command: FactoryPluginsBindProjectInput) => Promise<PluginProjectBinding>;
}
interface DraftRule {
  key: string;
  trigger: NotificationRule["trigger"];
  target: string;
  workflowId: string;
  nodeId: string;
  enabled: boolean;
}
interface Draft {
  base: number | null;
  enabled: boolean;
  rules: DraftRule[];
}
const decodeRules = Schema.decodeUnknownOption(Schema.Array(NotificationRule), {
  onExcessProperty: "error",
});
const isAlias = (value: string) => /^[a-zA-Z0-9._-]{1,64}$/.test(value);
const field =
  "mt-1 w-full rounded border border-border bg-background px-2 py-1.5 text-xs text-foreground";

export function NotificationEditor(props: Props) {
  return <ProjectRules key={props.projectId} {...props} />;
}

function ProjectRules({ projectId, data, binding, canEdit, onSave }: Props) {
  const gt = useGT();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<PluginProjectBinding>();
  const [busy, setBusy] = useState(false);
  const current = saved && (!binding || binding.updatedAtMs < saved.updatedAtMs) ? saved : binding;
  const targets = (data.notificationTargets ?? []).filter((t) => isAlias(t.id));
  const receipts = data.notificationReceipts ?? [];
  const triggers = {
    waiting: gt`Someone has to act`,
    needs_attention: gt`Approval requested`,
    blocked: gt`Failed or over budget`,
    done: gt`Run completed`,
    lane_entered: gt`Step entered`,
  };
  const events: Record<string, string> = {
    ...triggers,
    budget_breached: gt`Budget cap reached`,
    verify_blocked: gt`Verification blocked`,
    turn_runaway: gt`Turn hit its runaway limit`,
    lesson_flagged: gt`Builder lesson flagged`,
    question_asked: gt`The agent asked a question`,
    question_reminder: gt`Little time left to answer`,
    check_paused: gt`A check couldn’t run`,
  };
  const outcomes = new Map([
    ["pending", [gt`Queued`, gt`Waiting for dispatch. Saving rules cancels queued events.`]],
    [
      "access_pending",
      [
        gt`Queued`,
        gt`Access check unavailable. Factory will recheck the rule owner’s permissions in one minute.`,
      ],
    ],
    ["sending", [gt`Sending`, gt`Refresh to check the outcome before taking action.`]],
    [
      "unknown",
      [
        gt`Delivery unconfirmed`,
        gt`The destination may have received this event. Check its history for the run ID before sending manually. Factory will not retry.`,
      ],
    ],
    [
      "held",
      [
        gt`Held`,
        gt`Not sent. Ask an operator to verify the rule owner's access and destination, then save the rules for future events. If the project couldn’t be read, Factory tries again by itself.`,
      ],
    ],
    [
      "rejected",
      [
        gt`Rejected`,
        gt`The endpoint returned a non-success response. Check the destination logs and server configuration.`,
      ],
    ],
    ["superseded", [gt`Canceled`, gt`Rules changed before dispatch.`]],
    ["run_advanced", [gt`Superseded`]],
    ["quiet_hours", [gt`Quiet hours`, gt`Delivery resumes after this destination’s quiet hours.`]],
    ["delivered", [gt`Accepted by destination`]],
  ]);
  const existing = Option.getOrUndefined(decodeRules(current ? current.config.rules : []));
  const model = draft ?? {
    base: current?.updatedAtMs ?? null,
    enabled: current?.enabled ?? false,
    rules: (existing ?? []).map((rule, index) => ({
      key: JSON.stringify([current?.updatedAtMs, index, rule]),
      ...rule,
      workflowId: rule.workflowId ?? "",
      nodeId: rule.nodeId ?? "",
    })),
  };
  const update = (i: number, changes: Partial<DraftRule>) =>
    setDraft({
      ...model,
      rules: model.rules.map((rule, index) => (i === index ? { ...rule, ...changes } : rule)),
    });
  // An older server refuses rules with the "waiting" trigger.
  const knowsWaiting = targets.some((t) => t.appUrl !== undefined);
  const sendsWaits = model.rules.some((r) => r.enabled && r.trigger === "waiting");
  const withAppUrl = (state: "missing" | "invalid") =>
    targets
      .filter((t) => t.appUrl === state)
      .map((t) => t.id)
      .join(", ");
  const withoutLink = withAppUrl("missing");
  const badLink = withAppUrl("invalid");
  const addRule = (trigger: DraftRule["trigger"]) =>
    setDraft({
      ...model,
      rules: [
        ...model.rules,
        {
          key: randomUUID(),
          trigger,
          target: targets[0]!.id,
          workflowId: "",
          nodeId: "",
          enabled: true,
        },
      ],
    });
  const invalid =
    model.rules.some((r) => !isAlias(r.target)) ||
    model.rules.length > 32 ||
    (model.enabled &&
      (!model.rules.some((r) => r.enabled) ||
        model.rules.some((r) => r.enabled && !targets.some((t) => t.id === r.target))));
  const stale = draft !== null && draft.base !== (current?.updatedAtMs ?? null);
  const locked = !existing || !canEdit || busy || stale;
  const canAdd = !locked && targets.length > 0 && model.rules.length < 32;
  const save = async () => {
    if (locked || !draft || invalid) return;
    setBusy(true);
    setError("");
    try {
      const result = await onSave({
        projectId,
        pluginName: FACTORY_NOTIFICATIONS_PLUGIN,
        enabled: draft.enabled,
        expectedUpdatedAtMs: draft.base,
        config: {
          rules: draft.rules.map((r) => ({
            trigger: r.trigger,
            target: r.target,
            enabled: r.enabled,
            ...(r.workflowId.trim() ? { workflowId: r.workflowId.trim() } : {}),
            ...(r.nodeId.trim() ? { nodeId: r.nodeId.trim() } : {}),
          })),
        },
      });
      setSaved(result);
      setDraft(null);
    } catch {
      setError(
        gt`Save unconfirmed. Refresh to check the saved rules, your access and available destinations before trying again.`,
      );
    }
    setBusy(false);
  };
  return (
    <div
      className="space-y-4 rounded-xl border border-border bg-card p-4 text-xs"
      data-testid="notification-rules"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-2 font-medium">
          <input
            type="checkbox"
            disabled={locked || (!targets.length && !model.enabled)}
            checked={model.enabled}
            onChange={(e) => setDraft({ ...model, enabled: e.target.checked })}
          />
          {gt`Send workflow notifications`}
        </label>
        <Button
          variant="outline"
          size="compact"
          disabled={!canAdd}
          onClick={() =>
            addRule(
              knowsWaiting && !model.rules.some((r) => r.trigger === "waiting")
                ? "waiting"
                : "done",
            )
          }
        >{gt`Add rule`}</Button>
      </div>
      {!targets.length ? (
        <p className="break-words text-muted-foreground">{gt`No usable destinations. Ask the server administrator to check ANDURIL_FACTORY_NOTIFICATION_TARGETS_JSON for valid JSON, the project ID, unique aliases and HTTPS URLs, then refresh.`}</p>
      ) : (
        <p className="text-muted-foreground">{gt`Use server-managed aliases only. Notifications share the event, workflow and run IDs, and the request’s title when a build waits for someone. Webhooks also include project and step IDs. Leave filters blank to match all workflows and steps. Budget breaches and blocked verifications go to every active “Failed or over budget” rule without filters.`}</p>
      )}
      <p className="font-medium">
        {draft
          ? model.enabled
            ? gt`Unsaved changes · Notifications will be on after saving.`
            : gt`Unsaved changes · Notifications will be paused after saving.`
          : current?.enabled
            ? gt`Notifications enabled`
            : gt`Notifications paused`}
      </p>
      {withoutLink && (
        <p className="break-words text-muted-foreground">{gt`Messages to these destinations can’t link to the request, because the server has no appUrl for them: ${withoutLink}. The server administrator can add it in ANDURIL_FACTORY_NOTIFICATION_TARGETS_JSON.`}</p>
      )}
      {badLink && (
        <p className="break-words text-destructive">{gt`Messages to these destinations can’t link to the request, because their appUrl can’t be used: ${badLink}. It must be an HTTPS address without a path. The server administrator can correct it in ANDURIL_FACTORY_NOTIFICATION_TARGETS_JSON.`}</p>
      )}
      {knowsWaiting && existing && model.enabled && !sendsWaits && (
        <div className="flex flex-wrap items-center gap-2">
          <p>{gt`Questions and checks that couldn’t run are not sent.`}</p>
          <Button
            variant="outline"
            size="compact"
            disabled={!canAdd}
            onClick={() => addRule("waiting")}
          >{gt`Send them too`}</Button>
        </div>
      )}
      {!existing && (
        <p role="alert">{gt`Cannot read the saved rules. Refresh or ask an administrator to repair the configuration. Editing is locked to prevent data loss.`}</p>
      )}
      {model.rules.map((rule, i) => (
        <fieldset
          key={rule.key}
          disabled={locked}
          className="min-w-0 space-y-3 rounded-lg border border-border bg-background/60 p-3"
        >
          <legend className="px-1 text-muted-foreground">{gt`Rule ${i + 1}`}</legend>
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
            <label>
              {gt`When`}
              <select
                className={field}
                value={rule.trigger}
                onChange={(e) => {
                  const trigger = e.target.value as DraftRule["trigger"];
                  update(i, {
                    trigger,
                    ...(trigger === "waiting" && { workflowId: "", nodeId: "" }),
                  });
                }}
              >
                {Object.entries(triggers)
                  .filter(
                    ([value]) => knowsWaiting || value !== "waiting" || rule.trigger === "waiting",
                  )
                  .map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              {gt`Destination`}
              <select
                className={field}
                value={isAlias(rule.target) ? rule.target : ""}
                onChange={(e) => update(i, { target: e.target.value })}
              >
                {!targets.some((t) => t.id === rule.target) && (
                  <option value={isAlias(rule.target) ? rule.target : ""} disabled>
                    {isAlias(rule.target) ? gt`Unavailable · ${rule.target}` : gt`Invalid alias`}
                  </option>
                )}
                {targets.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.id} · {t.format === "slack" ? gt`Slack` : gt`Webhook`}
                  </option>
                ))}
              </select>
            </label>
            {rule.trigger === "waiting" ? (
              <p className="text-muted-foreground md:col-span-2">{gt`Sends the agent’s questions and checks that couldn’t run, from the whole project. The message has the request’s title (up to 120 characters), but not the question or its answers. For approvals, add an “Approval requested” rule. Nothing is sent in quiet hours, so the time to answer can run out before they end.`}</p>
            ) : (
              <>
                <label>
                  {gt`Workflow ID`}
                  <input
                    className={field}
                    value={rule.workflowId}
                    placeholder={gt`Any workflow`}
                    onChange={(e) => update(i, { workflowId: e.target.value })}
                  />
                </label>
                <label>
                  {gt`Step ID`}
                  <input
                    className={field}
                    value={rule.nodeId}
                    placeholder={gt`Any step`}
                    onChange={(e) => update(i, { nodeId: e.target.value })}
                  />
                </label>
              </>
            )}
          </div>
          {!targets.some((t) => t.id === rule.target) && (
            <p className="text-destructive">
              {isAlias(rule.target)
                ? gt`Destination unavailable. Choose another, deactivate this rule or pause notifications before saving.`
                : gt`Invalid destination. Choose a server alias or remove this rule before saving.`}
            </p>
          )}
          <div className="flex items-center justify-between">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={rule.enabled}
                onChange={(e) => update(i, { enabled: e.target.checked })}
              />
              {gt`Active rule`}
            </label>
            <Button
              variant="outline"
              size="compact"
              onClick={() =>
                setDraft({ ...model, rules: model.rules.filter((_, index) => index !== i) })
              }
            >{gt`Remove`}</Button>
          </div>
        </fieldset>
      ))}
      {draft && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <p className="mr-auto text-muted-foreground">{gt`Saving cancels all queued notifications. Sends already in progress may finish. Future events follow the new rules, and so do questions and checks that still wait.`}</p>
          <Button
            size="compact"
            disabled={busy}
            variant="outline"
            onClick={() => {
              setError("");
              setDraft(null);
            }}
          >{gt`Discard`}</Button>
          <Button
            size="compact"
            disabled={locked || invalid}
            onClick={save}
          >{gt`Save rules`}</Button>
        </div>
      )}
      {saved && !draft && saved.updatedAtMs === current?.updatedAtMs && (
        <p role="status">
          {saved.enabled
            ? gt`Rules saved and enabled.`
            : gt`Rules saved. Notifications are paused.`}
        </p>
      )}
      {model.enabled && !model.rules.some((r) => r.enabled) && (
        <p role="alert">{gt`Add or activate at least one rule, or pause notifications.`}</p>
      )}
      {model.rules.length >= 32 && <p>{gt`Maximum 32 rules. Remove a rule to add another.`}</p>}
      {stale && (
        <p role="alert">{gt`The server policy changed. Discard this draft to load the latest rules.`}</p>
      )}
      {error && !stale && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <section className="space-y-2 border-t border-border pt-3">
        <h4 className="font-semibold">{gt`Delivery history`}</h4>
        <p className="text-muted-foreground">
          {data.notificationReceipts === undefined
            ? gt`Delivery history unavailable. Refresh to check again.`
            : receipts.length === 0
              ? gt`No notification events recorded for this project.`
              : gt`Up to 12 recent events by queue time, newest first. Refresh to update.`}
        </p>
        <ol className="divide-y divide-border">
          {receipts.map((receipt) => {
            const [label, detail] = outcomes.get(receipt.status) ?? [
              gt`Unrecognized status`,
              gt`Check the destination before taking action.`,
            ];
            return (
              <li key={receipt.seq} className="space-y-1 py-2">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <strong
                    className={
                      ["held", "rejected", "unknown"].includes(receipt.status)
                        ? "text-destructive"
                        : ""
                    }
                  >
                    {label}
                  </strong>
                  <span className="break-all">
                    {isAlias(receipt.target) ? receipt.target : gt`Invalid alias`}
                  </span>
                  <span>
                    {Object.hasOwn(events, receipt.trigger)
                      ? events[receipt.trigger]
                      : gt`Unknown event`}
                  </span>
                  <time className="ml-auto text-muted-foreground">
                    {new Date(receipt.atMs).toLocaleString()}
                  </time>
                </div>
                <p className="text-muted-foreground">
                  {gt`Run`} <code className="break-all">{receipt.runId}</code>
                </p>
                {detail && <p>{detail}</p>}
              </li>
            );
          })}
        </ol>
      </section>
    </div>
  );
}

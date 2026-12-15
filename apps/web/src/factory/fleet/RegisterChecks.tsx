import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useId, useState } from "react";
import { useGT } from "gt-react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { useEnvironmentQuery } from "../../state/query";
import { factoryAuthoringEnvironment } from "../authoring/authoringRpc";

export type PendingCheck = {
  readonly actionId: string;
  readonly version: number;
  readonly contentSha256: string;
};

// Typed paths outlive the panel, so a trip to the Board to confirm the repository keeps them.
const draftPaths = new Map<string, string>();

/** Registers a routed check from the project checkout. The server pins the committed bytes. */
export function RegisterChecks(props: {
  readonly projectId?: ProjectId | undefined;
  readonly pending: ReadonlyArray<PendingCheck>;
  readonly disabled: boolean;
  readonly repositoryConfirmed?: boolean | undefined;
  readonly onRegister: (check: PendingCheck, scriptRelPath: string) => Promise<string | null>;
}) {
  const gt = useGT();
  const draft = (key: string) => `${props.projectId ?? ""}:${key}`;
  const [paths, setPaths] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      props.pending.flatMap((check) => {
        const key = `${check.actionId}@${check.version}`;
        const path = draftPaths.get(draft(key));
        return path === undefined ? [] : [[key, path]];
      }),
    ),
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ key: string; detail: string } | null>(null);
  return (
    <div className="space-y-2">
      {props.repositoryConfirmed === false ? (
        <p className="text-warning-foreground">
          {gt`First confirm the repository and base branch on the Board with Use this repository. Registering reads the committed script from that checkout.`}
        </p>
      ) : null}
      {props.pending.map((check) => {
        const key = `${check.actionId}@${check.version}`;
        const path = (paths[key] ?? "").trim();
        const register = async () => {
          setBusy(key);
          setFailure(null);
          const detail = await props.onRegister(check, path);
          setBusy(null);
          if (detail !== null) setFailure({ key, detail });
          else draftPaths.delete(draft(key));
        };
        return (
          <form
            key={key}
            className="space-y-1"
            onSubmit={(event) => {
              event.preventDefault();
              if (path && !props.disabled && busy === null) void register();
            }}
          >
            <label className="block space-y-1">
              <span className="block text-2xs text-muted-foreground">
                {gt`Script path in the project checkout for ${key}`}{" "}
                <code className="break-all">{check.contentSha256.slice(0, 12)}</code>
              </span>
              <Input
                value={paths[key] ?? ""}
                onChange={(event) => {
                  draftPaths.set(draft(key), event.target.value);
                  setPaths({ ...paths, [key]: event.target.value });
                }}
                placeholder="scripts/check"
              />
            </label>
            <Button size="sm" type="submit" disabled={!path || props.disabled || busy !== null}>
              {busy === key ? gt`Registering…` : gt`Register check`}
            </Button>
            {failure?.key === key ? (
              <p role="alert" className="text-destructive">
                {gt`Not registered. Workers only run the committed, executable file whose SHA-256 matches the route.`}{" "}
                {failure.detail}
              </p>
            ) : null}
          </form>
        );
      })}
    </div>
  );
}

export type RouteCheckInput = {
  readonly actionId: string;
  /** Present for a new check: registered from the project checkout in the same change. */
  readonly scriptRelPath?: string;
  readonly capability: string | null;
  readonly syncFromCoordinator?: boolean;
};

export type RouteCheckOutcome =
  | { readonly failure: string }
  | { readonly overriddenBySetting: boolean };

/** Sends a registered check, or a new one from the project checkout, to added workers. No restart. */
export function RouteCheck(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly disabled: boolean;
  readonly collapsed: boolean;
  readonly repositoryConfirmed?: boolean | undefined;
  readonly onRoute: (input: RouteCheckInput) => Promise<RouteCheckOutcome>;
}) {
  const gt = useGT();
  const checks = useEnvironmentQuery(
    factoryAuthoringEnvironment.listTrustedActions({
      environmentId: props.environmentId,
      input: { projectId: props.projectId },
    }),
  );
  const latest = new Map<string, { label: string; version: number }>();
  for (const action of checks.data?.actions ?? []) {
    if (action.actionId === "review.codex" || action.actionId === "build.codex") continue;
    if ((latest.get(action.actionId)?.version ?? 0) >= action.version) continue;
    latest.set(action.actionId, {
      label: `${action.displayLabel} · ${action.scriptRelPath} · v${action.version}`,
      version: action.version,
    });
  }
  const draft = (field: string) => `${props.projectId}:new-check:${field}`;
  const [open, setOpen] = useState(!props.collapsed);
  const [selected, setSelected] = useState("");
  const [name, setName] = useState(() => draftPaths.get(draft("name")) ?? "");
  const [path, setPath] = useState(() => draftPaths.get(draft("path")) ?? "");
  const [capability, setCapability] = useState("node.build");
  const [snapshot, setSnapshot] = useState(false);
  const snapshotHelp = useId();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{
    failed: boolean;
    text: string;
    overridden?: boolean;
  } | null>(null);
  const isNew = selected === "";
  const ready = !!capability.trim() && (!isNew || (!!name.trim() && !!path.trim()));
  const run = async (input: RouteCheckInput, done: string) => {
    setBusy(true);
    setOutcome(null);
    const result = await props.onRoute(input);
    setBusy(false);
    if ("failure" in result) return setOutcome({ failed: true, text: result.failure });
    setOutcome({ failed: false, text: done, overridden: result.overriddenBySetting });
    if (input.scriptRelPath === undefined) return;
    draftPaths.delete(draft("name"));
    draftPaths.delete(draft("path"));
    checks.refresh();
  };
  const routed = capability.trim();
  const sync = snapshot ? { syncFromCoordinator: true } : {};
  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">{gt`Send a check to added workers`}</summary>
      <form
        className="mt-2 space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!ready || props.disabled || busy) return;
          void run(
            isNew
              ? { actionId: name.trim(), scriptRelPath: path.trim(), capability: routed, ...sync }
              : { actionId: selected, capability: routed, ...sync },
            gt`Added workers with ${routed} now run this check.`,
          );
        }}
      >
        <label className="block space-y-1">
          <span className="block text-2xs text-muted-foreground">{gt`Check`}</span>
          <select
            data-testid="route-check-select"
            value={selected}
            onChange={(event) => {
              setSelected(event.currentTarget.value);
              setOutcome(null);
            }}
            className="w-full rounded border border-border bg-background p-1"
          >
            <option value="">{gt`New check from the project checkout`}</option>
            {[...latest].map(([actionId, { label }]) => (
              <option key={actionId} value={actionId}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {isNew ? (
          <>
            {props.repositoryConfirmed === false ? (
              <p className="text-warning-foreground">
                {gt`First confirm the repository and base branch on the Board with Use this repository. Registering reads the committed script from that checkout.`}
              </p>
            ) : null}
            <label className="block space-y-1">
              <span className="block text-2xs text-muted-foreground">{gt`Check name`}</span>
              <Input
                value={name}
                onChange={(event) => {
                  draftPaths.set(draft("name"), event.target.value);
                  setName(event.target.value);
                }}
                placeholder="lint"
              />
            </label>
            <label className="block space-y-1">
              <span className="block text-2xs text-muted-foreground">
                {gt`Script path in the project checkout`}
              </span>
              <Input
                value={path}
                onChange={(event) => {
                  draftPaths.set(draft("path"), event.target.value);
                  setPath(event.target.value);
                }}
                placeholder="scripts/check"
              />
            </label>
            <p className="text-muted-foreground">{gt`Commit the script and make it executable. Workers only run the committed bytes.`}</p>
          </>
        ) : null}
        <label className="block space-y-1">
          <span className="block text-2xs text-muted-foreground">
            {gt`Capability the worker needs`}
          </span>
          <Input value={capability} onChange={(event) => setCapability(event.target.value)} />
        </label>
        <div className="space-y-0.5">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              aria-describedby={snapshotHelp}
              checked={snapshot}
              onChange={(event) => setSnapshot(event.currentTarget.checked)}
            />
            {gt`Send this server’s snapshot of each revision`}
          </label>
          <p id={snapshotHelp} className="text-2xs text-muted-foreground">
            {gt`This server sends its copy of the revision to the worker, which runs the check on that copy instead of its own checkout. Only for workers whose manifest syncs from the coordinator, and only if you trust them with the project’s code.`}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" type="submit" disabled={!ready || props.disabled || busy}>
            {busy
              ? gt`Saving…`
              : isNew
                ? gt`Register and send to added workers`
                : gt`Send to added workers`}
          </Button>
          {isNew ? null : (
            <Button
              size="sm"
              variant="outline"
              type="button"
              disabled={props.disabled || busy}
              onClick={() =>
                void run(
                  { actionId: selected, capability: null },
                  gt`Added workers no longer run this check.`,
                )
              }
            >
              {gt`Stop sending to added workers`}
            </Button>
          )}
        </div>
        {outcome?.failed ? (
          <p role="alert" className="text-destructive">
            {gt`Not changed.`} {outcome.text}
          </p>
        ) : outcome ? (
          <div role="status" className="space-y-1">
            <p className="text-muted-foreground">{outcome.text}</p>
            {outcome.overridden ? (
              <p className="text-warning-foreground">
                {gt`The server’s ANDURIL_FACTORY_REMOTE_CHECKS setting also routes this check, and its route stays in effect until it is removed from the setting and the server restarts.`}
              </p>
            ) : null}
          </div>
        ) : null}
      </form>
    </details>
  );
}

export type RegisteredCheck = { readonly actionId: string; readonly contentSha256: string };

/** Lists registered checks with a confirmed removal. Removal applies to every project. */
export function RegisteredChecks(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly disabled: boolean;
  readonly reregister?: ReadonlyArray<RegisteredCheck> | undefined;
  readonly onRemove: (check: RegisteredCheck) => Promise<string | null>;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // Subscribed while mounted so reopening can refresh a list changed by a registration.
  const checks = useEnvironmentQuery(
    factoryAuthoringEnvironment.listTrustedActions({
      environmentId: props.environmentId,
      input: { projectId: props.projectId },
    }),
  );
  const actions = (checks.data?.actions ?? []).filter(
    ({ actionId }) => actionId !== "review.codex" && actionId !== "build.codex",
  );
  return (
    <details
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
        if (event.currentTarget.open) checks.refresh();
      }}
      className="space-y-2"
    >
      <summary className="cursor-pointer font-medium">{gt`Registered checks`}</summary>
      {!open ? null : checks.isPending ? (
        <p>{gt`Loading…`}</p>
      ) : checks.error ? (
        <p role="alert">{gt`Could not load registered checks. Check the connection and refresh.`}</p>
      ) : actions.length === 0 ? (
        <p className="text-muted-foreground">{gt`No checks are registered.`}</p>
      ) : (
        <ul className="space-y-2">
          {actions.map((action) => {
            const key = action.actionId + "@" + action.contentSha256;
            const stale = props.reregister?.some(
              (check) =>
                check.actionId === action.actionId && check.contentSha256 === action.contentSha256,
            );
            const remove = async () => {
              setBusy(true);
              setFailure(null);
              const detail = await props.onRemove(action);
              setBusy(false);
              if (detail === null) {
                setConfirming(null);
                checks.refresh();
              } else setFailure(detail);
            };
            return (
              <li key={key} className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 flex-1 break-all">
                    {action.displayLabel} · <code>{action.scriptRelPath}</code> · v{action.version}{" "}
                    <code>{action.contentSha256.slice(0, 12)}</code>
                  </span>
                  {stale ? (
                    <span className="font-medium text-warning-foreground">{gt`Register again`}</span>
                  ) : null}
                  {confirming === key ? null : (
                    <Button
                      size="sm"
                      variant="outline"
                      type="button"
                      disabled={props.disabled}
                      onClick={() => {
                        setFailure(null);
                        setConfirming(key);
                      }}
                    >
                      {gt`Remove…`}
                    </Button>
                  )}
                </div>
                {stale ? (
                  <p className="text-muted-foreground">{gt`Registered before Factory recorded the checkout, so routed runs refuse it. Remove it, then register it from the project checkout.`}</p>
                ) : null}
                {confirming === key ? (
                  <div className="space-y-1">
                    <p>{gt`Removing this check cancels its queued jobs in every project. Workers are no longer offered it. Running jobs finish.`}</p>
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        variant="destructive"
                        type="button"
                        disabled={props.disabled || busy}
                        onClick={() => void remove()}
                      >
                        {busy ? gt`Removing…` : gt`Remove check`}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        type="button"
                        disabled={busy}
                        onClick={() => setConfirming(null)}
                      >
                        {gt({
                          context: "button, keeps a registered check instead of removing it",
                        })`Keep`}
                      </Button>
                    </div>
                    {failure ? (
                      <p role="alert" className="text-destructive">
                        {failure}
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </details>
  );
}

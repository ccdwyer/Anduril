import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FactoryControlMode } from "@t3tools/contracts/factorySteering";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { useContext, useState } from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../components/ui/alert-dialog";
import { Button } from "../../components/ui/button";
import { Textarea } from "../../components/ui/textarea";
import { useEnvironmentQuery } from "../../state/query";
import { factorySteeringEnvironment, setFactoryControl } from "../steering/steeringRpc";

const strictness: Record<FactoryControlMode, number> = { open: 0, drain: 1, freeze: 2 };

/** The factory-wide stop: everyone sees it while in force; the server decides who may change it. */
export function FactoryControlStatus({
  environmentId,
  hideOpen,
}: {
  environmentId: EnvironmentId;
  hideOpen?: boolean;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const query = useEnvironmentQuery(
    factorySteeringEnvironment.control({ environmentId, input: {} }),
  );
  const [target, setTarget] = useState<FactoryControlMode | null>(null);
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const control = query.data;
  if (query.error && !control) return <p role="alert">{query.error}</p>;
  if (
    !control ||
    (control.mode === "open" &&
      (!control.canSet || (hideOpen && !message && !target && !query.error)))
  )
    return null;

  const stops = {
    drain: gt`No new request can start. Requests already running continue.`,
    freeze: gt`New builds, workflows and tasks due on a schedule wait. Chats you start during a freeze still run and cost money. Chats from before wait. After a restart, a running build may start another paid turn.`,
  };
  const title = {
    open: gt`Factory open`,
    drain: gt`New requests paused`,
    freeze: gt`Factory frozen`,
  }[control.mode];
  const liftedBy =
    control.liftableBy === "global_operator"
      ? gt`A global operator can lift it.`
      : gt`Project roles are off, so the environment owner can lift it.`;
  const setBy = control.setByName ?? control.setBy;
  const offered = (["drain", "freeze", "open"] as const).filter((mode) =>
    mode === "open"
      ? control.mode !== "open" && control.canLift
      : control.canSet && strictness[mode] > strictness[control.mode],
  );
  const label = { drain: gt`Drain`, freeze: gt`Freeze`, open: gt`Resume` };
  const confirmLabel = {
    drain: gt`Drain Factory`,
    freeze: gt`Freeze Factory`,
    open: gt`Resume Factory`,
  };
  const consequence = {
    drain: `${stops.drain} ${gt`A chat started while Factory is stopped can never be queued, even after you resume.`}`,
    freeze: `${stops.freeze} ${gt`Corrections that need a new turn are held until the freeze is lifted. A chat started while Factory is stopped can never be queued, even after you resume.`}`,
    open: gt`New requests and turns can start again, and held work is released after fresh checks. Chats started while Factory was stopped still cannot be queued. Start a new request instead.`,
  };

  const submit = async () => {
    const trimmed = reason.trim();
    if (!target || !trimmed) return;
    setPending(true);
    const result = await setFactoryControl(registry, environmentId, {
      mode: target,
      reason: trimmed as never,
    });
    setPending(false);
    setTarget(null);
    setReason("");
    query.refresh();
    if (AsyncResult.isSuccess(result)) {
      setMessage(null);
      return;
    }
    const error = AsyncResult.isFailure(result)
      ? Option.getOrNull(Cause.findErrorOption(result.cause))
      : null;
    const refusal =
      error && typeof error === "object" && "reason" in error ? String(error.reason) : null;
    setMessage(
      refusal === "not_permitted"
        ? gt`You are not allowed to change the factory control. Nothing changed.`
        : refusal === "loosen_needs_owner"
          ? `${gt`Only the owner can lift the factory control. Nothing changed.`} ${liftedBy}`
          : gt`The factory control could not be saved. Nothing changed. Try again.`,
    );
  };

  function action(mode: FactoryControlMode) {
    return (
      <Button
        size="xs"
        variant="outline"
        disabled={pending}
        onClick={() => {
          setTarget(mode);
          setMessage(null);
        }}
      >
        {label[mode]}
      </Button>
    );
  }

  return (
    <div
      className={
        control.mode === "open"
          ? "text-xs text-muted-foreground"
          : "flex flex-wrap items-start gap-2 rounded-md border border-warning/32 bg-warning-surface px-3 py-2 text-xs wrap-anywhere"
      }
    >
      {query.error && <p role="alert">{query.error}</p>}
      <div role="status" className="min-w-0 flex-1 space-y-0.5">
        {control.mode !== "open" && (
          <>
            <p className="font-medium">{title}</p>
            <p>{gt`These controls affect every project on this server.`}</p>
            <p>{stops[control.mode]}</p>
            {setBy && (
              <p className="text-muted-foreground">
                {gt`Set by ${{ name: setBy }}`}
                {control.setAtMs !== null &&
                  ` · ${new Date(control.setAtMs).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`}
                {control.reason && `: ${control.reason}`}
              </p>
            )}
            <p className="text-muted-foreground">{liftedBy}</p>
          </>
        )}
      </div>
      {offered.includes("open") && action("open")}
      {offered.some((mode) => mode !== "open") && (
        <details className="w-full space-y-2">
          <summary className="cursor-pointer font-medium">{gt`Administrator controls`}</summary>
          {control.mode === "open" && (
            <>
              <p>{title}</p>
              <p>{gt`These controls affect every project on this server.`}</p>
            </>
          )}
          {offered
            .filter((mode) => mode !== "open")
            .map((mode) => (
              <div key={mode} className="flex items-baseline gap-2">
                {action(mode)}
                <span>{consequence[mode]}</span>
              </div>
            ))}
        </details>
      )}
      {message && (
        <p role="alert" className="w-full text-destructive">
          {message}
        </p>
      )}
      <AlertDialog
        open={target !== null}
        onOpenChange={(open) => {
          if (!open) {
            setTarget(null);
            setReason("");
          }
        }}
      >
        <AlertDialogPopup>
          {target && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>{confirmLabel[target]}?</AlertDialogTitle>
                <AlertDialogDescription>{consequence[target]}</AlertDialogDescription>
              </AlertDialogHeader>
              <label className="grid gap-1 px-6 text-sm">
                <span>{gt`Reason`}</span>
                <Textarea
                  aria-label={gt`Reason`}
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                />
              </label>
              <AlertDialogFooter>
                <AlertDialogClose render={<Button variant="outline" type="button" />}>
                  {gt`Cancel`}
                </AlertDialogClose>
                <Button
                  type="button"
                  disabled={pending || reason.trim() === ""}
                  onClick={() => void submit()}
                >
                  {confirmLabel[target]}
                </Button>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}

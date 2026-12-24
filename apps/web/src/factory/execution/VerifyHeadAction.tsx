import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  FactoryVerifyHeadPlatform,
  FactoryVerifyHeadRun,
} from "@t3tools/contracts/factoryExecution";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react";
import { ShieldCheckIcon } from "lucide-react";
import { useContext, useId, useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { Textarea } from "../../components/ui/textarea";
import { randomUUID } from "../../lib/utils";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { VerdictSummaryTable } from "../evidence/VerdictSummaryTable";
import { factoryExecutionEnvironment, verifyFactoryHead } from "./executionRpc";

const PLATFORMS: ReadonlyArray<FactoryVerifyHeadPlatform> = ["web", "ios", "android"];

type Translate = ReturnType<typeof useGT>;

function statusLabel(status: FactoryVerifyHeadRun["status"], gt: Translate) {
  switch (status) {
    case "pending":
      return gt`Waiting for a verifier`;
    case "running":
      return gt`Verifying`;
    case "verified":
      return gt`Verified`;
    case "failed":
      return gt`A check failed`;
    case "blocked":
      return gt`Blocked: no verifier could decide`;
    case "superseded":
      return gt`Superseded`;
  }
}

/** Board action: verify an existing branch, commit or pull request with the project's verifiers. */
export function VerifyHeadAction({
  environmentId,
  projectId,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
}) {
  const gt = useGT();
  const allowed = useAtomValue(
    factoryExecutionEnvironment.verifyHead.permissionAtom(environmentId),
  );
  const [open, setOpen] = useState(false);
  if (!allowed) return null;
  return (
    <>
      <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
        <ShieldCheckIcon />
        {gt`Verify a branch or PR…`}
      </Button>
      {open && (
        <VerifyHeadDialog
          environmentId={environmentId}
          projectId={projectId}
          close={() => setOpen(false)}
        />
      )}
    </>
  );
}

export interface VerifyHeadDraft {
  readonly ref: string;
  readonly criteria: string;
  readonly platforms: ReadonlyArray<FactoryVerifyHeadPlatform>;
  readonly commandId: string;
}

interface VerifyHeadStarted {
  readonly verificationId: string;
  readonly warnings: ReadonlyArray<string>;
}

function VerifyHeadDialog({
  environmentId,
  projectId,
  close,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  close: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const [started, setStarted] = useState<VerifyHeadStarted | null>(null);
  const start = async (
    draft: VerifyHeadDraft,
  ): Promise<VerifyHeadStarted | { problem: string }> => {
    try {
      const response = await verifyFactoryHead(registry, environmentId, {
        projectId,
        ref: draft.ref,
        criteria: draft.criteria,
        commandId: draft.commandId,
        ...(draft.platforms.length > 0 ? { platforms: draft.platforms } : {}),
      });
      if (AsyncResult.isSuccess(response)) return response.value;
      return {
        problem: AsyncResult.isFailure(response)
          ? formatEnvironmentQueryError(response.cause, m)
          : gt`Action failed`,
      };
    } catch (error) {
      return { problem: error instanceof Error ? error.message : gt`Action failed` };
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <DialogPopup className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{gt`Verify a branch or PR`}</DialogTitle>
          <DialogDescription>
            {gt`The project's verifiers check an existing commit, branch or pull request against your criteria, the same way they check a build.`}
          </DialogDescription>
        </DialogHeader>
        {started ? (
          <>
            <DialogPanel>
              <VerifyHeadResult
                environmentId={environmentId}
                verificationId={started.verificationId}
                warnings={started.warnings}
              />
            </DialogPanel>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setStarted(null)}>
                {gt`Verify another`}
              </Button>
              <Button type="button" onClick={close}>{gt`Close`}</Button>
            </DialogFooter>
          </>
        ) : (
          <VerifyHeadForm start={start} onStarted={setStarted} close={close} />
        )}
      </DialogPopup>
    </Dialog>
  );
}

/** The form alone: `start` answers with the new verification or why it was refused. */
export function VerifyHeadForm({
  start,
  onStarted,
  close,
}: {
  start: (draft: VerifyHeadDraft) => Promise<VerifyHeadStarted | { problem: string }>;
  onStarted: (started: VerifyHeadStarted) => void;
  close: () => void;
}) {
  const gt = useGT();
  const id = useId();
  const [ref, setRef] = useState("");
  const [criteria, setCriteria] = useState("");
  const [platforms, setPlatforms] = useState<ReadonlyArray<FactoryVerifyHeadPlatform>>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // One id per draft: a retry after a lost reply replays the same verification.
  const commandId = useRef<string | null>(null);

  async function submit() {
    if (busy) return;
    if (!ref.trim() || !criteria.trim()) {
      setProblem(gt`Enter a branch, commit or pull request and at least one criterion.`);
      return;
    }
    if (commandId.current === null) commandId.current = `verify-head:${randomUUID()}`;
    setBusy(true);
    setProblem(null);
    const answer = await start({
      ref: ref.trim(),
      criteria,
      platforms,
      commandId: commandId.current,
    });
    setBusy(false);
    if ("problem" in answer) setProblem(answer.problem);
    else onStarted(answer);
  }

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <DialogPanel>
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-ref`}>{gt`Branch, commit or pull request`}</Label>
            <Input
              id={`${id}-ref`}
              value={ref}
              placeholder={gt`feature/checkout, a commit id, or pr:12`}
              onChange={(event) => {
                setRef(event.currentTarget.value);
                commandId.current = null;
              }}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-criteria`}>{gt`Acceptance criteria`}</Label>
            <Textarea
              id={`${id}-criteria`}
              rows={5}
              value={criteria}
              placeholder={gt`One per line, for example: The page shows "Order placed"`}
              onChange={(event) => {
                setCriteria(event.currentTarget.value);
                commandId.current = null;
              }}
            />
            <p className="text-xs text-muted-foreground">
              {gt`Start a line with [web], [ios] or [android] to check it on one platform only.`}
            </p>
          </div>
          <fieldset className="flex flex-col gap-1.5">
            <legend className="text-sm font-medium">{gt`Platforms`}</legend>
            <div className="flex flex-wrap gap-4">
              {PLATFORMS.map((platform) => (
                <label key={platform} className="flex items-center gap-2">
                  <Checkbox
                    checked={platforms.includes(platform)}
                    onCheckedChange={(checked) => {
                      setPlatforms((list) =>
                        checked ? [...list, platform] : list.filter((entry) => entry !== platform),
                      );
                      commandId.current = null;
                    }}
                  />
                  {platform}
                </label>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">
              {gt`Leave all unchecked to use every verifier the project has turned on.`}
            </p>
          </fieldset>
          {problem && (
            <p role="alert" className="text-sm whitespace-pre-line text-destructive">
              {problem}
            </p>
          )}
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={close}>{gt`Cancel`}</Button>
        <Button type="submit" disabled={busy}>{gt`Verify`}</Button>
      </DialogFooter>
    </form>
  );
}

function VerifyHeadResult({
  environmentId,
  verificationId,
  warnings,
}: {
  environmentId: EnvironmentId;
  verificationId: string;
  warnings: ReadonlyArray<string>;
}) {
  const query = useEnvironmentQuery(
    factoryExecutionEnvironment.getVerifyHead({ environmentId, input: { verificationId } }),
  );
  return <VerifyHeadRunView run={query.data} error={query.error} warnings={warnings} />;
}

export function VerifyHeadRunView({
  run,
  error,
  warnings,
}: {
  run: FactoryVerifyHeadRun | null;
  error: string | null;
  warnings: ReadonlyArray<string>;
}) {
  const gt = useGT();
  if (error)
    return (
      <p role="alert" className="text-sm text-destructive">
        {error}
      </p>
    );
  if (!run) return <p role="status">{gt`Loading the verification…`}</p>;
  const final = run.status !== "pending" && run.status !== "running";
  return (
    <div className="flex flex-col gap-3 text-sm">
      <p role="status" className="font-medium">
        {statusLabel(run.status, gt)}
      </p>
      <p className="text-muted-foreground">
        {gt`${{ ref: run.ref }} at ${{ sha: run.headSha.slice(0, 12) }} on ${{ platforms: run.platforms.join(", ") }}`}
      </p>
      {run.detail && <p className="text-muted-foreground">{run.detail}</p>}
      {warnings.length > 0 && (
        <ul className="list-disc ps-5 text-xs text-warning-foreground">
          {warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      )}
      {run.acceptance && (final || run.verdicts.length > 0) ? (
        <VerdictSummaryTable
          criteria={run.criteria}
          verdicts={run.verdicts}
          accounting={run.acceptance.accounting}
          acceptance={run.acceptance}
        />
      ) : (
        <ul className="flex flex-col gap-1">
          {run.criteria.map((criterion) => (
            <li key={criterion.criterionId}>
              <span className="text-muted-foreground">{final ? gt`No verdict` : gt`Waiting`}</span>{" "}
              {criterion.expectationText}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

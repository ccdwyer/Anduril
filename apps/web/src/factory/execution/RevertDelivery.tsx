import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryExecutionError,
  type FactoryExecutionRevertCheckRefusal,
  type FactoryExecutionRevertOperationView,
  type FactoryExecutionRevertResultView,
  REVERT_HELD_UNOPENED,
  REVERT_PR_NOT_CREATED,
} from "@t3tools/contracts/factoryExecution";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { useContext, useState } from "react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { formatFullTimestamp } from "../../timestampFormat";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { memberName } from "../org/memberName";
import { factoryExecutionEnvironment, revertFactoryRun } from "./executionRpc";

const isExecutionError = Schema.is(FactoryExecutionError);

type Target = {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  correlationId: string;
  repo: string;
  baseBranch: string;
  mergeSha: string;
  prUrl?: string | null;
  prHost?: string | null;
  /** The latest rollback the server holds for this merge, so its state survives a reload. */
  persisted?: FactoryExecutionRevertOperationView | null;
};
export function RevertDelivery(props: Target) {
  const { environmentId, correlationId, repo, baseBranch, mergeSha } = props;
  const allowed = useAtomValue(factoryExecutionEnvironment.revertRun.permissionAtom(environmentId));
  return allowed ? (
    <RevertReview
      key={JSON.stringify([
        environmentId,
        correlationId,
        repo,
        baseBranch,
        mergeSha,
        props.prHost,
        props.prUrl,
      ])}
      {...props}
    />
  ) : null;
}

function RevertReview(props: Target) {
  const { environmentId, correlationId, repo, baseBranch, mergeSha } = props;
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<FactoryExecutionRevertResultView | null>(null);
  const [check, setCheck] = useState<FactoryExecutionRevertCheckRefusal | null>(null);
  const [skipping, setSkipping] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const whoami = useEnvironmentQuery(factoryRolesEnvironment.whoami({ environmentId, input: {} }));
  // The server allows only a project owner to skip; a global operator is not enough.
  const owner = !!whoami.data?.principal?.rolesByProject[props.projectId]?.includes("owner");
  const canRelease = owner || !!whoami.data?.principal?.globalOperator;
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const invalid = /<!--|-->/.test(reason);
  const operation = receipt?.operation ?? props.persisted ?? undefined;
  const verified = operation?.status === "verified_restored";
  const conflict = operation?.status === "conflict_parked";
  // The server starts a new attempt after a failure only when no rollback pull request exists.
  const failed = operation?.status === "failed";
  const final = verified || conflict || (failed && operation.revertPrNumber != null);
  const retry = !!operation || !!error || !!check;
  // Held after a PR request GitHub never answered; the server releases it only after a fresh read.
  const heldBranch =
    operation &&
    !final &&
    !failed &&
    operation.revertPrNumber == null &&
    (operation.errorMessage?.includes(REVERT_HELD_UNOPENED) ||
      error?.includes(REVERT_HELD_UNOPENED))
      ? operation.revertBranch
      : null;
  const roster = useEnvironmentQuery(
    factoryRolesEnvironment.listProjectMembers({
      environmentId,
      input: { projectId: props.projectId },
    }),
  );
  const skipActor = operation?.checkSkip?.actorId;
  const skipMember = roster.error
    ? undefined
    : roster.data?.members?.find(
        (member) => member.projectId === props.projectId && member.actorId === skipActor,
      );
  const skippedBy = skipMember ? memberName(skipMember, gt) : skipActor;
  const skip = check?.status === "blocked" ? check.detail : null;
  const confirm = async (mode?: "skip" | "release") => {
    if (!(open || mode) || busy || invalid || !reason.trim()) return;
    setBusy(true);
    // A failed or released attempt is not resumed; the server starts a new one.
    const bound =
      mode === "release" || receipt?.operation.status === "failed" ? undefined : receipt?.operation;

    try {
      const response = await revertFactoryRun(registry, environmentId, {
        sourceCorrelationId: correlationId,
        repo,
        baseBranch,
        expectedMergeCommitSha: mergeSha,
        ...(props.prUrl ? { expectedPrUrl: props.prUrl } : {}),
        reason: reason.trim(),
        ...(mode === "skip" && skip ? { skipBlockedCheck: { blockedReason: skip } } : {}),
        ...(mode === "release" && heldBranch
          ? { releaseUnopenedPr: { revertBranch: heldBranch } }
          : {}),
      });
      const failure = AsyncResult.isFailure(response) ? Cause.squash(response.cause) : null;
      const refusal = isExecutionError(failure) ? failure.revertCheck : undefined;
      if (refusal) {
        setCheck(refusal);
        setError(null);
        return;
      }
      // The server answered with a definite failure and its reason.
      if (isExecutionError(failure)) {
        setCheck(null);
        setError(failure.message);
        return;
      }
      const result = AsyncResult.isSuccess(response) ? response.value.revert : null;
      const returned = result?.operation;
      const repository =
        repo.split("/").length === 2 ? (props.prHost ?? "github.com") + "/" + repo : repo;
      if (
        result &&
        returned?.sourceCorrelationId === correlationId &&
        returned.sourceMergeSha === mergeSha &&
        (!props.prUrl || props.prUrl.endsWith(`/pull/${returned.sourcePrNumber}`)) &&
        (returned.revertPrNumber == null
          ? returned.revertPrUrl == null && returned.status !== "verified_restored"
          : Number.isSafeInteger(returned.revertPrNumber) &&
            returned.revertPrNumber > 0 &&
            returned.revertPrNumber !== returned.sourcePrNumber &&
            returned.revertPrUrl?.toLowerCase() ===
              `https://${repository.toLowerCase()}/pull/${returned.revertPrNumber}`) &&
        (!bound ||
          (returned.revertId === bound.revertId &&
            returned.sourcePrNumber === bound.sourcePrNumber &&
            returned.preRunTreeSha === bound.preRunTreeSha &&
            returned.sourceMergeMethod === bound.sourceMergeMethod &&
            returned.revertBranch === bound.revertBranch &&
            (bound.revertCommitSha == null || returned.revertCommitSha === bound.revertCommitSha) &&
            (bound.revertPrNumber == null || returned.revertPrNumber === bound.revertPrNumber))) &&
        (returned.status !== "verified_restored" ||
          (returned.preRunTreeSha?.trim() &&
            returned.postRevertTreeSha?.trim() &&
            returned.exactTreeMatch === result.exactTreeMatch &&
            result.exactTreeMatch === (returned.preRunTreeSha === returned.postRevertTreeSha)))
      ) {
        setReceipt(result);
        setCheck(null);
        setError(null);
      } else {
        setError(
          gt`Could not confirm the revert. Check the repository and your access before trying again.`,
        );
      }
    } catch {
      setError(
        gt`Connection interrupted. Check the repository for a revert PR before trying again.`,
      );
    } finally {
      setBusy(false);
      setOpen(false);
      setSkipping(false);
      setReleasing(false);
    }
  };

  return (
    <div className="min-w-0 space-y-2 text-sm [overflow-wrap:anywhere]">
      {error ? <p role="alert">{error}</p> : null}
      {check ? (
        <div role="alert" className="space-y-1">
          <p className="font-medium">
            {check.status === "failed"
              ? gt`The reverted code does not build`
              : gt`The build check could not run`}
          </p>
          <p>{check.detail}</p>
          <p>
            {check.status === "failed"
              ? gt`The rollback was not published. The build check runs the project's own pinned build recipe on a clean copy of the revert commit.`
              : owner
                ? gt`The rollback was not published. Fix the cause and retry, or publish it without the build check.`
                : gt`The rollback was not published. Fix the cause and retry, or ask a project owner to publish it without the build check.`}
          </p>
        </div>
      ) : null}
      {skip && owner && !operation ? (
        skipping ? (
          <div className="space-y-2 rounded-lg border border-border p-3">
            <p className="font-medium">{gt`Publish without the build check?`}</p>
            <p>{gt`This skips the build check, which runs the project's own pinned build recipe on a clean copy of the revert commit. It could not run because:`}</p>
            <p>{skip}</p>
            <p>{gt`The pull request still needs the repository's required checks and approval. Your name and the time are recorded, and this rollback will always show that it was published without a build check.`}</p>
            <div className="flex flex-wrap gap-2">
              <Button
                size="compact"
                variant="destructive"
                disabled={busy || invalid || !reason.trim()}
                onClick={() => confirm("skip")}
              >
                {busy ? gt`Checking revert…` : gt`Publish without build check`}
              </Button>
              <Button
                size="compact"
                variant="outline"
                disabled={busy}
                onClick={() => setSkipping(false)}
              >{gt`Cancel`}</Button>
            </div>
          </div>
        ) : (
          <Button size="compact" variant="outline" onClick={() => setSkipping(true)}>
            {gt`Publish without build check…`}
          </Button>
        )
      ) : null}
      {heldBranch ? (
        !canRelease ? (
          <p>{gt`A project owner can release this rollback once GitHub shows no pull request from its branch.`}</p>
        ) : releasing ? (
          <div className="space-y-2 rounded-lg border border-border p-3">
            <p className="font-medium">{gt`Release this rollback?`}</p>
            <p>{gt`GitHub showed no pull request from ${{ branch: heldBranch }} when Factory last checked. Releasing checks again, then retires this attempt and rebuilds the rollback on the current base. If a pull request from that branch turns up later, Factory stops before opening another one. Your name and the time are recorded.`}</p>
            <label className="block space-y-1">
              <span>{gt`Reason`}</span>
              <Input
                size="sm"
                value={reason}
                maxLength={500}
                disabled={busy}
                aria-invalid={invalid}
                onChange={(event) => setReason(event.target.value)}
              />
            </label>
            <div className="flex flex-wrap gap-2">
              <Button
                size="compact"
                variant="destructive"
                disabled={busy || invalid || !reason.trim()}
                onClick={() => confirm("release")}
              >
                {busy ? gt`Checking revert…` : gt`Release and rebuild`}
              </Button>
              <Button
                size="compact"
                variant="outline"
                disabled={busy}
                onClick={() => setReleasing(false)}
              >{gt`Cancel`}</Button>
            </div>
          </div>
        ) : (
          <Button size="compact" variant="outline" onClick={() => setReleasing(true)}>
            {gt`Release held rollback…`}
          </Button>
        )
      ) : null}
      {operation ? (
        <div role="status" className="space-y-1">
          <p className="font-medium">
            {verified && skippedBy
              ? gt`Revert merged with the build check skipped by ${{ owner: skippedBy }}`
              : verified
                ? gt`Revert verified`
                : conflict
                  ? gt`Revert stopped by a conflict`
                  : operation.status === "merged"
                    ? gt`Merge recorded · verification pending`
                    : operation.status === "failed"
                      ? gt`Revert needs investigation`
                      : operation.errorMessage?.startsWith(REVERT_PR_NOT_CREATED)
                        ? gt`Revert pull request was not created`
                        : gt`Remote outcome unconfirmed`}
          </p>
          <p>
            <code>
              {repo} → {baseBranch}
            </code>
            {operation.revertPrNumber ? gt` · PR #${operation.revertPrNumber}` : null}
          </p>
          {operation.checkSkip ? (
            <p>
              {gt`Published without build check by ${{ actor: skippedBy }} on ${{ date: formatFullTimestamp(new Date(operation.checkSkip.atMs).toISOString(), timestampFormat) }}. It could not run: ${{ cause: operation.checkSkip.reason }}`}
            </p>
          ) : null}
          {verified ? (
            <p>
              {operation.exactTreeMatch === true
                ? gt`The restored tree matches the original.`
                : gt`The delivery was reversed. Other changes remain, so the tree differs from the original.`}
            </p>
          ) : conflict ? (
            <>
              <p>{operation.errorMessage}</p>
              <p>{gt`Factory cannot finish this rollback because a later change touched the same lines, and it will not retry it here. To undo the delivery, revert it by hand in a separate pull request and resolve these files with the branch owner.`}</p>
            </>
          ) : (
            <>
              {operation.errorMessage ? <p>{operation.errorMessage}</p> : null}
              <p>
                {failed && !final
                  ? gt`No rollback pull request was opened, so you can try again once the cause is fixed.`
                  : gt`Check the revert branch and PR history. If the result stays unclear, ask the repository owner to reconcile it before making another change.`}
              </p>
            </>
          )}
          <details>
            <summary className="cursor-pointer">{gt`Revert details`}</summary>
            <p>
              {gt`Original merge`} <code>{mergeSha}</code>
            </p>
            <p>
              {gt`Revert branch`} <code>{operation.revertBranch}</code>
            </p>
            {operation.revertCommitSha ? (
              <p>
                {gt`Proposed commit`} <code>{operation.revertCommitSha}</code>
              </p>
            ) : null}
            <p>
              {gt`Operation`} <code>{operation.revertId}</code>
            </p>
          </details>
        </div>
      ) : null}
      {final ? null : open ? (
        <div className="space-y-2 rounded-lg border border-border p-3">
          <p className="font-medium">{retry ? gt`Review retry` : gt`Revert this delivery?`}</p>
          <p>
            <code>
              {repo} → {baseBranch}
            </code>
          </p>
          <p className="text-xs text-muted-foreground">
            {gt`Original merge`} <code>{mergeSha}</code>
          </p>
          <p>
            {retry
              ? gt`Factory checks for an existing revert first. Continuing can still open or merge a pull request.`
              : gt`Factory will try to open and merge a pull request that reverses only this delivery. Unrelated work stays in place. Conflicts stop the revert.`}
          </p>
          <label className="block space-y-1">
            <span>{gt`Reason`}</span>
            <Input
              size="sm"
              value={reason}
              maxLength={500}
              disabled={busy}
              aria-invalid={invalid}
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          <p className="text-xs text-muted-foreground">{gt`The reason may appear in the commit and pull request. Leave out secrets.`}</p>
          {invalid ? <p role="alert">{gt`Remove HTML comment markers from the reason.`}</p> : null}
          <div className="flex flex-wrap gap-2">
            <Button
              size="compact"
              variant="destructive"
              disabled={busy || invalid || !reason.trim()}
              onClick={() => confirm()}
            >
              {busy ? gt`Checking revert…` : retry ? gt`Confirm retry` : gt`Confirm revert`}
            </Button>
            <Button
              size="compact"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setReason("");
                setOpen(false);
              }}
            >{gt`Cancel`}</Button>
          </div>
        </div>
      ) : (
        <Button size="compact" variant="outline" onClick={() => setOpen(true)}>
          {retry ? gt`Review retry` : gt`Review revert`}
        </Button>
      )}
    </div>
  );
}

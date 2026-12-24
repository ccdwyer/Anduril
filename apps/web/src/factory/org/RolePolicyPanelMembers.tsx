import { useLocation } from "@tanstack/react-router";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryProjectRole as ProjectRoles,
  type ProjectMemberEntry,
  type FactoryProjectRole,
  type ProjectAccessAction,
} from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { useContext, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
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
import { Radio, RadioGroup } from "../../components/ui/radio-group";
import { Input } from "../../components/ui/input";
import { useEnvironmentQuery } from "../../state/query";
import {
  factoryRolesEnvironment,
  revokeFactoryProjectRole,
  setFactoryProjectRole,
} from "../fleet/fleetRpc";
import { memberDisplayName, memberName, memberRoleLabel } from "./memberName";

interface MembersProps {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  role: FactoryProjectRole;
  onSelectRole: (role: FactoryProjectRole) => void;
  waitingForPolicy: boolean;
  canManage: boolean;
  pmRequestWarning: (roles: readonly FactoryProjectRole[]) => string | undefined;
  onMembersChange?: (() => void) | undefined;
  disabled: boolean;
  actions: (role: FactoryProjectRole) => readonly ProjectAccessAction[];
  labels: Record<ProjectAccessAction, string>;
  showRoster?: boolean | undefined;
  reviewRequest?: { readonly actorId: string; readonly seq: number } | undefined;
}

export function RolePolicyPanelMembers({
  environmentId,
  projectId,
  role,
  onSelectRole,
  waitingForPolicy,
  canManage,
  pmRequestWarning,
  onMembersChange,
  disabled,
  actions,
  labels,
  showRoster = true,
  reviewRequest,
}: MembersProps) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const identity = useEnvironmentQuery(
    factoryRolesEnvironment.whoami({ environmentId, input: {} }),
  );
  const roster = useEnvironmentQuery(
    factoryRolesEnvironment.listProjectMembers({ environmentId, input: { projectId } }),
  );
  const canGrant = useAtomValue(
    factoryRolesEnvironment.setProjectRole.permissionAtom(environmentId),
  );
  const canRevoke = useAtomValue(
    factoryRolesEnvironment.revokeProjectRole.permissionAtom(environmentId),
  );
  const [selection, setSelection] = useState<{
    target: string;
    member: ProjectMemberEntry | undefined;
  }>();
  const [submissionDraft, setSubmissionDraft] = useState<boolean>();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string>();
  const actor = identity.data?.principal;
  const targetSection = useRef<HTMLElement>(null);
  const review = useRef<HTMLDivElement>(null);
  const hash = useLocation({ select: (location) => location.hash });
  const loaded = !!actor && !!roster.data && !identity.error && !roster.error;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The member form mounts after the project policies and roster arrive.
  useEffect(() => {
    if (loaded && hash === "factory-submit-access")
      targetSection.current?.scrollIntoView({ block: "start" });
  }, [loaded, hash]);
  const refresh = () => {
    identity.refresh();
    roster.refresh();
  };
  const [reviewSeq, setReviewSeq] = useState<number>();
  if (loaded && reviewRequest && reviewRequest.seq !== reviewSeq) {
    setReviewSeq(reviewRequest.seq);
    setSelection({
      target: reviewRequest.actorId,
      member: roster.data?.members.find(
        (m) => m.projectId === projectId && m.actorId === reviewRequest.actorId,
      ),
    });
    setSubmissionDraft(undefined);
    setMessage(undefined);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Team's Review button sits outside this form; bring the review it opened into view.
  useEffect(() => {
    if (reviewSeq === undefined) return;
    review.current?.focus({ preventScroll: true });
    review.current?.scrollIntoView({ block: "nearest" });
  }, [reviewSeq]);
  if (!actor || !roster.data || identity.error || roster.error)
    return (
      <div role="status">
        {gt`Membership unavailable.`}{" "}
        <Button size="compact" onClick={refresh}>{gt`Refresh members`}</Button>
      </div>
    );
  const admin =
    canManage && (actor.globalOperator || actor.rolesByProject[projectId]?.includes("owner"));
  const members = roster.data.members.filter((m) => m.projectId === projectId);
  const owners = members.filter((m) => m.roles.includes("owner"));
  const selectTarget = (target: string) => {
    setSelection({ target, member: members.find((m) => m.actorId === target.trim()) });
    setSubmissionDraft(undefined);
    setMessage(undefined);
  };
  const showReview = (value: string, focus: boolean) => {
    flushSync(() => selectTarget(value));
    if (focus) review.current?.focus({ preventScroll: true });
    review.current?.scrollIntoView({ block: "nearest" });
  };
  const target = selection?.target ?? "";
  const id = target.trim();
  const member = members.find((m) => m.actorId === id);
  const who = (member && memberDisplayName(member)) ?? id;
  const roles = member?.roles ?? [];
  const revoke = roles.includes(role);
  const reviewed = selection?.member;
  const changed =
    reviewed?.roles.length !== member?.roles.length ||
    roles.some(
      (r) =>
        !reviewed?.roles.includes(r) ||
        reviewed.expiresAtMsByRole?.[r] !== member?.expiresAtMsByRole?.[r],
    ) ||
    !!reviewed?.submitWork !== !!member?.submitWork;
  const submitWork = submissionDraft ?? (!revoke || !!member?.submitWork);
  const modifyingGrant = role === "pm" && revoke && submitWork !== !!member?.submitWork;
  const lastOwner = revoke && role === "owner" && owners.length <= 1;
  const remaining = modifyingGrant
    ? roles
    : revoke
      ? roles.filter((r) => r !== role)
      : [...roles, role];
  const permissions = (rs: readonly FactoryProjectRole[], grant: boolean | undefined) => {
    const allowed = new Set(rs.flatMap(actions));
    const names = [...allowed].map((a) => labels[a]);
    if (grant && rs.includes("pm") && allowed.has("read_request") && !allowed.has("manage_intake"))
      names.push(gt`Can submit work to this project`);
    return names.join(", ") || gt`None`;
  };
  const blocked = disabled || pending || roster.isPending || identity.isPending;
  const removingRole = revoke && !modifyingGrant;
  const managesIntake =
    role === "pm" && remaining.some((r) => actions(r).includes("manage_intake"));
  const requestWarning =
    role === "pm" && !removingRole && (submitWork || managesIntake)
      ? pmRequestWarning(remaining)
      : undefined;
  const mayApply = removingRole ? canRevoke : canGrant;
  const apply = async () => {
    if (!admin || !id || blocked || changed || lastOwner || !mayApply) return;
    setPending(true);
    setMessage(undefined);
    try {
      const input = {
        projectId,
        actorId: SteeringAuthorId.make(id),
        role,
        ...(revoke ? { expectedExpiresAtMs: member?.expiresAtMsByRole?.[role] ?? null } : {}),
      };
      if (removingRole) {
        const result = await revokeFactoryProjectRole(registry, environmentId, {
          ...input,
          expectedRoles: roles,
        });
        if (
          !AsyncResult.isSuccess(result) ||
          !result.value.revoked ||
          result.value.remainingRoles.includes(role)
        ) {
          setMessage(
            gt`Removal unconfirmed. Check the refreshed roles and make sure another owner remains.`,
          );
          return;
        }
        setMessage(
          gt`Role removed. Remaining project roles for ${{ who }} include ${{ roles: result.value.remainingRoles.join(", ") || gt`none` }}.`,
        );
      } else {
        const result = await setFactoryProjectRole(registry, environmentId, {
          ...input,
          ...(role === "pm"
            ? { submitWork, expectedSubmitWork: revoke ? !!member?.submitWork : null }
            : {}),
        });
        if (
          !AsyncResult.isSuccess(result) ||
          result.value.member.actorId !== id ||
          result.value.member.projectId !== projectId ||
          !result.value.member.roles.includes(role) ||
          (role === "pm" && !!result.value.member.submitWork !== submitWork)
        ) {
          setMessage(
            modifyingGrant
              ? gt`Change unconfirmed. Refresh members before retrying.`
              : gt`Grant unconfirmed. Check the actor ID and ask a global operator to register new identities.`,
          );
          return;
        }
        setMessage(
          modifyingGrant
            ? `${gt`Submission access saved`} · ${who}`
            : result.value.member.expiresAtMsByRole?.[role] !== undefined
              ? `${who} · ${memberRoleLabel(result.value.member, role, gt)}`
              : gt`Granted ${{ role }} to ${{ who }}.`,
        );
      }
      setSelection(undefined);
    } catch {
      setMessage(gt`Change unconfirmed. Refresh members before retrying.`);
    } finally {
      setPending(false);
      refresh();
      onMembersChange?.();
    }
  };
  const temporaryEnd = member?.expiresAtMsByRole?.[role];
  const makePermanent = async () => {
    if (!admin || temporaryEnd === undefined || blocked || changed || !canGrant) return;
    setPending(true);
    setMessage(undefined);
    try {
      const result = await setFactoryProjectRole(registry, environmentId, {
        projectId,
        actorId: SteeringAuthorId.make(id),
        role,
        permanent: true,
        expectedExpiresAtMs: temporaryEnd,
      });
      setMessage(
        AsyncResult.isSuccess(result) &&
          result.value.member.actorId === id &&
          result.value.member.roles.includes(role) &&
          result.value.member.expiresAtMsByRole?.[role] === undefined
          ? gt`${{ who }} keeps ${{ role }} with no end date.`
          : gt`Change unconfirmed. Refresh members before retrying.`,
      );
      setSelection(undefined);
    } catch {
      setMessage(gt`Change unconfirmed. Refresh members before retrying.`);
    } finally {
      setPending(false);
      refresh();
      onMembersChange?.();
    }
  };
  return (
    <section
      id="factory-submit-access"
      ref={targetSection}
      className="space-y-2 break-words border-t border-border pt-3"
    >
      {showRoster ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="font-semibold">
            {gt`Project members`} ({members.length})
          </h4>
          <Button
            size="compact"
            variant="outline"
            disabled={pending}
            onClick={refresh}
          >{gt`Refresh members`}</Button>
        </div>
      ) : null}
      <p className="text-muted-foreground">
        {showRoster
          ? gt`Select a member and a role above to review access. Global operator rights are separate and remain after project roles are removed.`
          : gt`Select Review next to a person in Members, or enter their actor ID, to review their access. Global operator rights are separate and remain after project roles are removed.`}
      </p>
      {(showRoster ? members : []).map((m) => (
        <div
          key={m.actorId}
          className="flex flex-wrap items-center justify-between gap-2 border-b border-border py-1.5"
        >
          <div className="min-w-0">
            <strong>{memberName(m, gt)}</strong> <code className="break-all">{m.actorId}</code>
            {m.expiresAtMsByRole ? (
              m.roles.map((r) => <p key={r}>{memberRoleLabel(m, r, gt)}</p>)
            ) : (
              <p>{m.roles.join(", ")}</p>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            {admin && m.actorId !== actor.actorId && (
              <MemberAdminActions
                environmentId={environmentId}
                projectId={projectId}
                member={m}
                disabled={blocked}
                onStart={() => {
                  setSelection(undefined);
                  setPending(true);
                  setMessage(undefined);
                }}
                onDone={(result) => {
                  setMessage(result);
                  setPending(false);
                  refresh();
                  onMembersChange?.();
                }}
              />
            )}
            <Button
              size="compact"
              variant="outline"
              aria-label={gt`Review ${{ actorId: m.actorId }}`}
              disabled={blocked}
              onClick={() => showReview(m.actorId, true)}
            >{gt`Review`}</Button>
          </div>
        </div>
      ))}
      {admin && waitingForPolicy && (
        <p role="status">{gt`Save or discard the permission change above to manage members.`}</p>
      )}
      {admin && (
        <label className="block space-y-1">
          <span>
            {actor.globalOperator
              ? gt`Actor ID or new individual sign-in subject`
              : gt`Registered actor ID`}
          </span>
          <Input
            size="compact"
            value={target}
            disabled={blocked}
            onChange={(e) => {
              const value = e.target.value;
              if (!id && value.trim()) showReview(value, false);
              else selectTarget(value);
            }}
          />
        </label>
      )}
      {id && (
        <div
          ref={review}
          tabIndex={-1}
          className="space-y-2 rounded-md border border-border bg-muted/20 p-3"
        >
          <p className="break-all">
            <strong>{who}</strong> <code>{id}</code>
          </p>
          <p>
            {gt`Current project permissions`} · {permissions(roles, member?.submitWork)}
          </p>
          {admin && member && !revoke && roles.length > 0 && (
            <p className="flex flex-wrap items-center gap-2">
              {gt`${{ who }} doesn't have ${{ role }}.`}
              {roles.map((r) => (
                <Button
                  key={r}
                  size="compact"
                  variant="outline"
                  disabled={blocked}
                  onClick={() => onSelectRole(r)}
                >{gt`Manage ${{ role: r }}`}</Button>
              ))}
            </p>
          )}
          {member && temporaryEnd !== undefined && (
            <p className="flex flex-wrap items-center gap-2">
              {memberRoleLabel(member, role, gt)}
              {admin && !changed && !modifyingGrant && (
                <Button
                  size="compact"
                  variant="outline"
                  disabled={blocked || !canGrant}
                  onClick={() => void makePermanent()}
                >{gt`Make ${{ role }} permanent`}</Button>
              )}
            </p>
          )}
          {admin &&
            (changed ? (
              <>
                <p role="alert">{gt`Membership changed. Review the current permissions before making changes.`}</p>
                <Button size="compact" disabled={blocked} onClick={() => showReview(target, true)}>
                  {gt`Review`}
                </Button>
              </>
            ) : lastOwner ? (
              <p role="alert">{gt`Assign another owner before removing the last owner.`}</p>
            ) : (
              <>
                {!member && (
                  <p>{gt`No membership here. Verify the exact identity first. This grants access directly without sending an invitation.`}</p>
                )}
                {modifyingGrant ? (
                  <p>{gt`Only submission access will change. The PM role stays assigned.`}</p>
                ) : (
                  <p>
                    {gt`After change`} ·{" "}
                    {permissions(remaining, role === "pm" ? submitWork : member?.submitWork)}
                  </p>
                )}
                {role === "pm" && (
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={submitWork}
                      disabled={blocked || !canGrant}
                      onChange={(event) => setSubmissionDraft(event.target.checked)}
                    />
                    {gt`Can submit work to this project`}
                  </label>
                )}
                {requestWarning && <p role="alert">{requestWarning}</p>}
                {managesIntake && <p>{gt`Other project permissions already allow submission.`}</p>}
                {actor.actorId === id && removingRole && (
                  <p>{gt`You are removing your own role and may lose access.`}</p>
                )}
                <Button
                  size="compact"
                  variant={removingRole ? "destructive" : "default"}
                  disabled={blocked || !mayApply}
                  onClick={() => void apply()}
                >
                  {modifyingGrant
                    ? gt`Save submission access`
                    : revoke
                      ? gt`Revoke ${{ role }}`
                      : gt`Grant ${{ role }}`}
                </Button>
              </>
            ))}
        </div>
      )}
      {message && <p role="status">{message}</p>}
    </section>
  );
}

type MemberForActions = Pick<
  ProjectMemberEntry,
  "actorId" | "displayName" | "roles" | "expiresAtMsByRole"
>;

export function MemberAdminActions({
  environmentId,
  projectId,
  member,
  disabled,
  onStart,
  onDone,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  member: MemberForActions;
  disabled: boolean;
  onStart: () => void;
  onDone: (message: string) => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const canGrant = useAtomValue(
    factoryRolesEnvironment.setProjectRole.permissionAtom(environmentId),
  );
  const canRevoke = useAtomValue(
    factoryRolesEnvironment.revokeProjectRole.permissionAtom(environmentId),
  );
  const [dialog, setDialog] = useState<{ kind: "remove" | "change"; member: MemberForActions }>();
  const [nextRole, setNextRole] = useState<FactoryProjectRole>();
  const [nextSubmitWork, setNextSubmitWork] = useState(true);
  const [pending, setPending] = useState(false);
  const blocked = disabled || pending;
  const closeDialog = () => {
    setDialog(undefined);
    setNextRole(undefined);
    setNextSubmitWork(true);
  };
  const confirmDialog = async () => {
    if (!dialog || blocked) return;
    const { kind, member: target } = dialog;
    const name = memberName(target, gt);
    const next = nextRole;
    closeDialog();
    setPending(true);
    onStart();
    let message = gt`Change unconfirmed. Refresh members before retrying.`;
    try {
      if (kind === "remove") {
        const result = await revokeFactoryProjectRole(registry, environmentId, {
          projectId,
          actorId: target.actorId,
          expectedRoles: target.roles,
        });
        message =
          AsyncResult.isSuccess(result) &&
          result.value.revoked &&
          result.value.remainingRoles.length === 0
            ? gt`${{ name }} was removed from the project.`
            : gt`Removal unconfirmed. Check the refreshed roles and make sure another owner remains.`;
      } else if (next) {
        const result = await setFactoryProjectRole(registry, environmentId, {
          projectId,
          actorId: target.actorId,
          role: next,
          replaceRoles: true,
          expectedRoles: target.roles,
          ...(next === "pm" ? { submitWork: nextSubmitWork } : {}),
        });
        if (
          AsyncResult.isSuccess(result) &&
          result.value.member.roles.length === 1 &&
          result.value.member.roles[0] === next
        )
          message = gt`${{ name }} is now ${{ role: next }}.`;
      }
    } catch {
      message = gt`Change unconfirmed. Refresh members before retrying.`;
    } finally {
      setPending(false);
      onDone(message);
    }
  };
  return (
    <>
      <Button
        size="compact"
        variant="outline"
        aria-label={gt`Change role for ${{ name: memberName(member, gt) }}`}
        disabled={blocked || !canGrant}
        onClick={() => setDialog({ kind: "change", member })}
      >{gt`Change role`}</Button>
      <Button
        size="compact"
        variant="destructive-outline"
        aria-label={gt`Remove ${{ name: memberName(member, gt) }} from project`}
        disabled={blocked || !canRevoke}
        onClick={() => setDialog({ kind: "remove", member })}
      >{gt`Remove`}</Button>
      {dialog && (
        <AlertDialog open onOpenChange={(open) => !open && closeDialog()}>
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {dialog.kind === "remove"
                  ? gt`Remove ${{ name: memberName(dialog.member, gt) }} from this project?`
                  : gt`Change the role of ${{ name: memberName(dialog.member, gt) }}`}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {dialog.kind === "remove"
                  ? gt`They lose these project roles, and their pending invitations to this project are cancelled:`
                  : gt`They will have only the role you choose. Their current roles are replaced:`}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <div className="space-y-2 px-6">
              <ul>
                {dialog.member.roles.map((r) => (
                  <li key={r}>{memberRoleLabel(dialog.member, r, gt)}</li>
                ))}
              </ul>
              {dialog.kind === "change" && (
                <>
                  <RadioGroup
                    aria-label={gt`New project role`}
                    value={nextRole ?? ""}
                    onValueChange={(value) => setNextRole(value as FactoryProjectRole)}
                  >
                    {ProjectRoles.literals.map((r) => (
                      <label key={r} className="flex items-center gap-2">
                        <Radio
                          value={r}
                          disabled={
                            dialog.member.roles.length === 1 && dialog.member.roles[0] === r
                          }
                        />
                        {r}
                      </label>
                    ))}
                  </RadioGroup>
                  {nextRole === "pm" && (
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={nextSubmitWork}
                        onChange={(event) => setNextSubmitWork(event.target.checked)}
                      />
                      {gt`Can submit work to this project`}
                    </label>
                  )}
                </>
              )}
            </div>
            <AlertDialogFooter>
              <AlertDialogClose
                render={<Button variant="outline" type="button" />}
              >{gt`Cancel`}</AlertDialogClose>
              <Button
                type="button"
                variant={dialog.kind === "remove" ? "destructive" : "default"}
                disabled={blocked || (dialog.kind === "change" && !nextRole)}
                onClick={() => void confirmDialog()}
              >
                {dialog.kind === "remove" ? gt`Remove from project` : gt`Change role`}
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      )}
    </>
  );
}

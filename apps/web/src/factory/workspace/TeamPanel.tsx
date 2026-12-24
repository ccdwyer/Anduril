import { type EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { TeamInboxCursor, TeamInboxEscalation } from "@t3tools/contracts/factoryCollaboration";
import { type FactoryProjectRole, ProjectMemberEntry } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { useLocation } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { useEffect, useRef, useState } from "react";
import { useGT } from "gt-react";
import { Button } from "../../components/ui/button";
import { useEnvironmentQuery, useEnvironmentQueryRefresh } from "../../state/query";
import { fetchFactoryHttp } from "../factoryHttp";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { Discussion } from "../collaboration/RequestCollaboration";
import { OrgOperatorPanels } from "../org/OrgOperatorPanels";
import { memberName, memberRoleLabel } from "../org/memberName";
import { MemberSettingsPanel } from "../org/MemberSettingsPanel";
import { MemberAdminActions } from "../org/RolePolicyPanelMembers";
import { MissingProjectOwner, ProjectOwnerCheck } from "./FactoryEntry";

const decode = Schema.decodeUnknownSync(
  Schema.Struct({
    projectId: ProjectId,
    actorId: SteeringAuthorId,
    snoozed: Schema.optionalKey(Schema.Boolean),
    members: Schema.Array(
      Schema.Struct({
        actorId: SteeringAuthorId,
        displayName: Schema.NonEmptyString,
        roles: ProjectMemberEntry.fields.roles,
        expiresAtMsByRole: ProjectMemberEntry.fields.expiresAtMsByRole,
        locations: Schema.Array(
          Schema.Struct({ requestId: FactoryRequestId, runId: Schema.NullOr(Schema.String) }),
        ),
      }),
    ),
    next: Schema.optionalKey(TeamInboxCursor),
    inbox: Schema.Array(
      Schema.Struct({
        requestId: FactoryRequestId,
        holdSinceMs: Schema.optionalKey(Schema.Int),
        ownerEscalationDueAtMs: Schema.optionalKey(Schema.Int),
        quarantined: Schema.optionalKey(Schema.Boolean),
        escalationKind: Schema.optionalKey(Schema.Literals(["blocked", "stop"])),
        additionalEscalations: Schema.optionalKey(Schema.Array(TeamInboxEscalation)),
        unread: Schema.Int,
        assigned: Schema.Int,
        privateRevision: Schema.Int,
      }),
    ),
  }),
);

async function readTeam(
  response: Response,
  projectId: ProjectId,
  actorId: SteeringAuthorId,
  snoozed: boolean,
) {
  if (!response.ok) throw new Error();
  const next = decode(await response.json());
  if (next.actorId !== actorId || next.projectId !== projectId || !!next.snoozed !== snoozed)
    throw new Error();
  return next;
}

interface Props {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  actorId: SteeringAuthorId;
  projectName?: string;
  operatorProjectTitle?: string | undefined;
  roles: readonly FactoryProjectRole[];
  onInspect: (id: FactoryRequestId) => void;
  onOpenChat?: (id: FactoryRequestId) => void;
}

export function TeamPanel({
  environmentId,
  projectId,
  actorId,
  projectName,
  operatorProjectTitle,
  roles,
  onInspect,
  onOpenChat,
}: Props) {
  const gt = useGT();
  const policyMembers = useEnvironmentQueryRefresh(
    factoryRolesEnvironment.listProjectMembers({ environmentId, input: { projectId } }),
  );
  const linkedAccess = useLocation({
    select: (location) =>
      location.hash === "factory-submit-access" ||
      location.hash === "factory-request-permissions" ||
      location.hash === "factory-owner-role",
  });
  const [data, setData] = useState<ReturnType<typeof decode> | null>(null);
  const [pages, setPages] = useState<readonly TeamInboxCursor[]>([]);
  const [paging, setPaging] = useState(false);
  const [snoozed, setSnoozed] = useState(false);
  const after = pages.at(-1);
  const inboxHeading = useRef<HTMLHeadingElement>(null);
  const navigateInbox = (path: readonly TeamInboxCursor[]) => {
    setPaging(true);
    setPages(path);
    inboxHeading.current?.focus();
  };
  const [failed, setFailed] = useState(false);
  const refresh = useRef<() => void>(() => {});
  const [selected, select] = useState<FactoryRequestId | null>(null);
  const principal = useEnvironmentQuery(
    factoryRolesEnvironment.whoami({ environmentId, input: {} }),
  ).data?.principal;
  const manageMembers =
    roles.includes("owner") || (roles.includes("operator") && !!principal?.globalOperator);
  const [review, setReview] = useState<{ actorId: string; seq: number }>();
  const [memberChange, setMemberChange] = useState<{ pending: boolean; message?: string }>({
    pending: false,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Poll active collaborators only while this project is visible.
  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    let refreshAgain = false;
    async function load() {
      if (document.hidden || pending) return;
      pending = true;
      let transient = true;
      try {
        const response = await fetchFactoryHttp(environmentId, "/api/factory/team", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            projectId,
            expectedActorId: actorId,
            after,
            ...(snoozed ? { snoozed } : {}),
          }),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
        });
        transient = response.status >= 500 || response.status === 408 || response.status === 429;
        const next = await readTeam(response, projectId, actorId, snoozed);
        if (!controller.signal.aborted && !refreshAgain) {
          setFailed(false);
          setData(next);
        }
      } catch {
        if (!controller.signal.aborted) {
          if (!transient) {
            setData(null);
            select(null);
          }
          setFailed(true);
        }
      }
      pending = false;
      if (!controller.signal.aborted) {
        setPaging(false);
        if (refreshAgain) {
          refreshAgain = false;
          void load();
        }
      }
    }
    refresh.current = () => {
      // A poll already on the wire may predate a discussion or membership change.
      if (pending) refreshAgain = true;
      else void load();
    };
    void load();
    const timer = window.setInterval(() => void load(), 15000);
    document.addEventListener("visibilitychange", load, { signal: controller.signal });
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [environmentId, projectId, actorId, after, snoozed]);
  const scope = { environmentId, projectId };
  const next = data?.next;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
      <div className="mx-auto max-w-5xl space-y-5 p-4 text-sm sm:p-6">
        <header className="flex items-center justify-between gap-3">
          <h2 className="font-semibold text-lg">{gt`Project team`}</h2>
          <Button
            variant="outline"
            size="sm"
            onClick={() => refresh.current()}
          >{gt`Refresh`}</Button>
        </header>
        {failed ? (
          <p role="alert">{gt`Team access could not be verified. Check your connection and refresh.`}</p>
        ) : !data ? (
          <p role="status">{gt`Checking project membership…`}</p>
        ) : null}
        {data && (
          <div hidden={failed} className="space-y-5">
            <div className="grid gap-5 lg:grid-cols-2">
              <section className="min-w-0 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h3
                    ref={inboxHeading}
                    tabIndex={-1}
                    className="font-medium"
                  >{gt`My requests`}</h3>
                  {data.snoozed !== undefined && (
                    <Button
                      size="xs"
                      variant={snoozed ? "default" : "outline"}
                      aria-pressed={snoozed}
                      disabled={paging}
                      onClick={() => {
                        setSnoozed(!snoozed);
                        navigateInbox([]);
                      }}
                    >{gt`Snoozed`}</Button>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">{gt`Assignments, unread mentions, handoffs and requests with your private notes. Only you see this list.`}</p>
                {paging ? (
                  <p role="status">{gt`Loading requests…`}</p>
                ) : data.inbox.length === 0 ? (
                  <p className="rounded-lg border border-dashed p-4 text-xs">
                    {after
                      ? gt`No more requests on this page.`
                      : snoozed
                        ? gt`No snoozed requests.`
                        : gt`No requests need your attention.`}
                  </p>
                ) : (
                  data.inbox.map((item) => {
                    const alerts: TeamInboxEscalation[] =
                      item.holdSinceMs === undefined
                        ? []
                        : [
                            {
                              kind: item.quarantined
                                ? "quarantine"
                                : (item.escalationKind ?? "hold"),
                              sinceMs: item.holdSinceMs,
                            },
                            ...(item.additionalEscalations ?? []),
                          ];
                    return (
                      <div className="space-y-2 rounded-lg border p-3" key={item.requestId}>
                        {alerts.map(({ kind, sinceMs }) => (
                          <p key={kind} className="text-xs font-medium text-warning-foreground">
                            {kind === "quarantine" ? (
                              <>
                                {gt`Activity paused. Open the discussion to repair it.`}{" "}
                                <time>{new Date(sinceMs).toLocaleString()}</time>
                              </>
                            ) : kind === "blocked" ? (
                              gt`Blocked command escalated at ${{ time: new Date(sinceMs).toLocaleString() }}. Review it in chat.`
                            ) : kind === "stop" ? (
                              gt`Work restarted after a Stop. Escalated at ${{ time: new Date(sinceMs).toLocaleString() }}. Check the step in chat.`
                            ) : (
                              gt`Hold escalated to you. Review the request in chat. Held since ${{ time: new Date(sinceMs).toLocaleString() }}.`
                            )}
                          </p>
                        ))}
                        {item.ownerEscalationDueAtMs !== undefined && (
                          <p className="text-xs">
                            {gt`Owner escalation due`} ·{" "}
                            <time>{new Date(item.ownerEscalationDueAtMs).toLocaleString()}</time>
                          </p>
                        )}
                        <div className="flex flex-wrap gap-2 text-xs">
                          {item.unread > 0 && (
                            <span className="font-medium text-info">{gt`${{ count: item.unread }} unread`}</span>
                          )}
                          {!!item.assigned && <span>{gt`Assigned to me`}</span>}
                          {item.privateRevision > 0 && <span>{gt`Private note`}</span>}
                        </div>
                        <p className="break-all font-mono text-xs">{item.requestId}</p>
                        <div className="flex flex-wrap gap-2">
                          {onOpenChat && alerts.some(({ kind }) => kind !== "quarantine") && (
                            <Button
                              size="xs"
                              onClick={() => onOpenChat(item.requestId)}
                            >{gt`Open chat`}</Button>
                          )}
                          <Button
                            size="xs"
                            variant="outline"
                            aria-expanded={selected === item.requestId}
                            onClick={() =>
                              select(selected === item.requestId ? null : item.requestId)
                            }
                          >
                            {selected === item.requestId
                              ? gt`Close discussion`
                              : gt`Open discussion`}
                          </Button>
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => onInspect(item.requestId)}
                          >{gt`View run`}</Button>
                        </div>
                      </div>
                    );
                  })
                )}
                {(after || next) && (
                  <div className="flex flex-wrap items-center gap-2">
                    {after && (
                      <Button
                        variant="outline"
                        size="xs"
                        disabled={paging}
                        onClick={() => navigateInbox(pages.slice(0, -1))}
                      >{gt`Previous requests`}</Button>
                    )}
                    {next && (
                      <Button
                        variant="outline"
                        size="xs"
                        disabled={paging}
                        onClick={() => navigateInbox([...pages, next])}
                      >{gt`Next requests`}</Button>
                    )}
                  </div>
                )}
              </section>
              <section className="min-w-0 space-y-2">
                <h3 className="font-medium">
                  {gt`Members`} ({data.members.length})
                </h3>
                {!data.members.some((member) => member.roles.includes("owner")) &&
                  (operatorProjectTitle ? (
                    <ProjectOwnerCheck
                      {...scope}
                      projectTitle={operatorProjectTitle}
                      readinessFor={actorId}
                      refreshTeam={() => {
                        refresh.current();
                        policyMembers.refresh();
                      }}
                    />
                  ) : (
                    <p role="status" className="text-xs text-warning">
                      <MissingProjectOwner />
                    </p>
                  ))}
                <p className="text-xs text-muted-foreground">{gt`Activity shows open discussions in the last 45 seconds.`}</p>
                {memberChange.message && <p role="status">{memberChange.message}</p>}
                <ul className="divide-y rounded-lg border">
                  {data.members.map((m) => (
                    <li key={m.actorId} className="space-y-1 break-all p-3">
                      <p className="font-medium">
                        {memberName(m, gt)} {m.actorId === actorId && gt`(you)`}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {m.expiresAtMsByRole
                          ? m.roles.map((role) => (
                              <span key={role} className="block">
                                {memberRoleLabel(m, role, gt)}
                              </span>
                            ))
                          : m.roles.join(", ") + " · "}
                        <code>{m.actorId}</code>
                      </p>
                      {m.locations.map((l) => (
                        <button
                          type="button"
                          className="block text-left text-xs text-info hover:underline"
                          key={JSON.stringify(l)}
                          onClick={() => onInspect(l.requestId)}
                        >
                          {l.runId
                            ? gt`Active on run ${{ run: l.runId }}`
                            : gt`Active on request ${{ request: l.requestId }}`}
                        </button>
                      ))}
                      <div className="flex flex-wrap gap-2 pt-1">
                        {manageMembers && m.actorId !== actorId && (
                          <MemberAdminActions
                            environmentId={environmentId}
                            projectId={projectId}
                            member={m}
                            disabled={memberChange.pending}
                            onStart={() => setMemberChange({ pending: true })}
                            onDone={(message) => {
                              setMemberChange({ pending: false, message });
                              refresh.current();
                              policyMembers.refresh();
                            }}
                          />
                        )}
                        <Button
                          size="compact"
                          variant="outline"
                          aria-label={gt`Review ${m.actorId}`}
                          onClick={() =>
                            setReview({ actorId: m.actorId, seq: (review?.seq ?? 0) + 1 })
                          }
                        >{gt`Review`}</Button>
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            </div>
            {selected && (
              <section className="rounded-md border bg-card text-xs wrap-anywhere">
                <div className="flex items-center justify-between gap-2 p-3">
                  <h3 className="font-medium">{gt`Discussion for ${{ request: selected }}`}</h3>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => select(null)}
                  >{gt`Done`}</Button>
                </div>
                <Discussion
                  key={JSON.stringify([actorId, selected])}
                  expectedActorId={actorId}
                  {...scope}
                  requestId={selected}
                  onInboxChange={() => refresh.current()}
                />
              </section>
            )}
            <MemberSettingsPanel {...scope} members={data.members} />
            <OrgOperatorPanels
              projectName={projectName}
              {...scope}
              actorRoles={roles}
              onMembersChange={() => {
                setMemberChange({ pending: false });
                refresh.current();
              }}
              defaultOpen={linkedAccess || roles.includes("owner")}
              defaultTab="policies"
              showRoster={false}
              reviewRequest={review}
            />
          </div>
        )}
      </div>
    </div>
  );
}

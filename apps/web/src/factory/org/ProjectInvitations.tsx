import { Link, useLocation } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRolesError } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useProject } from "../../state/entities";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { teamLink, teamOrigin } from "./teamLink";
import { useTeamConnection } from "./useTeamConnection";
import { memberDisplayName, memberName } from "./memberName";
import { factoryLocation } from "../workspace/factoryLocation";
import { fetchFactoryHttp } from "../factoryHttp";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { useEnvironmentQuery } from "../../state/query";
import { StartFactoryRequest } from "../ideation/StartFactoryRequest";

const Invitation = Schema.Struct({
  inviteId: Schema.String,
  projectId: ProjectId,
  role: Schema.Literals(["developer", "pm"]),
  submitWork: Schema.optionalKey(Schema.Boolean),
  expiresAtMs: Schema.Number,
  guestDurationMs: Schema.NullOr(Schema.Number),
  recipientSuffix: Schema.String,
});
type Invitation = typeof Invitation.Type;
const identity = Schema.decodeUnknownSync(
  Schema.Struct({
    recipient: Schema.String,
    sessionBound: Schema.Boolean,
    displayName: Schema.NullOr(Schema.String),
    actorId: Schema.NullOr(Schema.String),
  }),
);
const inspect = Schema.decodeUnknownSync(
  Schema.Struct({
    invitation: Invitation,
    displayName: Schema.NullOr(Schema.String),
    projectName: Schema.optionalKey(Schema.String),
  }),
);
const isRolesError = Schema.is(FactoryRolesError);
const create = Schema.decodeUnknownSync(
  Schema.Struct({
    invitation: Invitation,
    token: Schema.String,
    pairing: Schema.optionalKey(
      Schema.Struct({ credential: Schema.NonEmptyString, expiresAt: Schema.String }),
    ),
  }),
);
const list = Schema.decodeUnknownSync(Schema.Struct({ invitations: Schema.Array(Invitation) }));
const accept = Schema.decodeUnknownSync(
  Schema.Struct({
    actorId: Schema.String,
    projectId: ProjectId,
    role: Invitation.fields.role,
    submitWork: Schema.optionalKey(Schema.Boolean),
    expiresAtMs: Schema.NullOr(Schema.Number),
  }),
);
const revoke = Schema.decodeUnknownSync(Schema.Struct({ revoked: Schema.Literal(true) }));
const existingMember = Schema.is(
  Schema.Struct({ error: Schema.Literal("already_member"), projectId: ProjectId }),
);
const unavailable = Schema.is(
  Schema.Struct({
    error: Schema.Literal("invitation_unavailable"),
    reason: Schema.optional(Schema.Literals(["invalid", "expired", "used", "revoked"])),
  }),
);
const profileChanged = Schema.is(Schema.Struct({ error: Schema.Literal("profile_changed") }));
async function send(
  environmentId: EnvironmentId,
  body: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  const response = await fetchFactoryHttp(environmentId, "/api/factory/invitations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
      : AbortSignal.timeout(15000),
  });
  if (response.status === 409 || response.status === 410)
    throw new Error("Invitation rejected", { cause: await response.json() });
  if (!response.ok) throw new Error("Invitation request failed", { cause: response.status });
  return response.json();
}
function invitationLink(environmentId: EnvironmentId, token: string) {
  if (!teamOrigin(window.location.origin)) return token;
  const url = new URL("/settings/access", window.location.origin);
  url.searchParams.set("machine", environmentId);
  url.hash = "factory-invite=" + token;
  return url.href;
}
function readToken(value: string) {
  return /^(?:.*#factory-invite=)?([a-zA-Z0-9_-]{43})$/.exec(value.trim())?.[1] ?? "";
}
function invitationRole(role: Invitation["role"], gt: ReturnType<typeof useGT>) {
  return role === "pm" ? gt`Project manager` : gt`Developer`;
}
function membershipTerm(ms: number | null) {
  if (ms === null) return "permanent";
  if (ms === 86_400_000) return "day";
  if (ms === 604_800_000) return "week";
  return undefined;
}
function duration(ms: number | null, gt: ReturnType<typeof useGT>) {
  switch (membershipTerm(ms)) {
    case "permanent":
      return gt`No expiry`;
    case "day":
      return gt`24 hours`;
    case "week":
      return gt`7 days`;
    default:
      return `${gt`Membership duration`} · ${gt`Unknown`}`;
  }
}

function submissionLabel(
  invite: { role: string; submitWork?: boolean },
  gt: ReturnType<typeof useGT>,
) {
  if (invite.role !== "pm") return null;
  return (
    <>
      {" "}
      ·{" "}
      {invite.submitWork
        ? gt`Can submit work to this project`
        : gt`This invitation does not grant submission access.`}
    </>
  );
}

function InvitationField({
  value,
  label,
  action,
  copied,
}: {
  value: string;
  label: string;
  action: string;
  copied?: boolean;
}) {
  const gt = useGT();
  const field = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<"idle" | "copying" | "copied" | "failed">(
    copied === undefined ? "idle" : copied ? "copied" : "failed",
  );
  const copy = async () => {
    setStatus("copying");
    try {
      setStatus((await writeTextToClipboard(value)) ? "copied" : "failed");
    } catch {
      field.current?.select();
      setStatus("failed");
    }
  };
  return (
    <>
      <Input
        ref={field}
        readOnly
        aria-label={label}
        value={value}
        onFocus={(e) => e.target.select()}
      />
      <Button size="compact" disabled={status === "copying"} onClick={() => void copy()}>
        {status === "copied" ? gt`Copied` : action}
      </Button>
      {status === "failed" && <p role="alert">{gt`Select the text and copy it manually.`}</p>}
    </>
  );
}

export function ManageProjectInvitations({
  environmentId,
  projectId,
  disabled,
  pmRequestWarning,
  pmManagesIntake,
  rolePermissions,
  openForFirstTeammate,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  disabled: boolean;
  openForFirstTeammate?: boolean;
  pmRequestWarning?: string | undefined;
  pmManagesIntake?: boolean;
  rolePermissions?: (role: Invitation["role"]) => string;
}) {
  const gt = useGT();
  const [recipient, setRecipient] = useState("");
  const connection = useTeamConnection(environmentId, disabled);
  const [byId, setById] = useState(false);
  const direct = connection.available && !byId && !recipient;
  const linked = useLocation({ select: (location) => location.hash === "factory-invite" });
  const [role, setRole] = useState<Invitation["role"]>("developer");
  const [submitWork, setSubmitWork] = useState(true);
  const [term, setTerm] = useState("day");
  const [pending, setPending] = useState<readonly Invitation[]>();
  const [issued, setIssued] = useState<ReturnType<typeof create> & { link: string }>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<
    "action" | "list" | "revoked" | "duration" | "connect"
  >();
  const refreshFailed = feedback === "list";
  const details = useRef<HTMLDetailsElement>(null);
  const openedForFirstTeammate = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The roster loads after mount; open the form once for an owner with no teammates, then leave it to them.
  useEffect(() => {
    if (!openForFirstTeammate || disabled || openedForFirstTeammate.current || !details.current)
      return;
    openedForFirstTeammate.current = true;
    details.current.open = true;
  }, [openForFirstTeammate, disabled]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The Board shortcut targets this form after the membership and policy reads finish.
  useEffect(() => {
    if (!linked || !details.current || disabled) return;
    details.current.open = true;
    details.current.scrollIntoView({ block: "start" });
  }, [linked, disabled]);
  const issuedId = issued?.invitation.inviteId;
  const listed = pending !== undefined;
  const watchList = listed && (!disabled || pending.length > 0);
  const applyList = (result: unknown, background = false) => {
    const { invitations } = list(result);
    if (invitations.some((i) => i.projectId !== projectId)) throw new Error();
    const completed = issuedId && !invitations.some((i) => i.inviteId === issuedId);
    if (completed) setIssued(undefined);
    if (!background || listed || completed) setPending(invitations);
    setFeedback((previous) => (previous === "list" ? undefined : previous));
  };

  const applyRefresh = useEffectEvent((result: unknown) => applyList(result, true));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Another client can create, accept, replace or revoke an invitation.
  useEffect(() => {
    const panel = details.current;
    if (!panel || (!issuedId && !watchList) || busy) return;
    const controller = new AbortController();
    const { signal } = controller;
    let loading = false;
    const refresh = async () => {
      if (loading || !panel.open || document.hidden) return;
      loading = true;
      try {
        const result = await send(environmentId, { action: "list", projectId }, signal);
        if (!signal.aborted) applyRefresh(result);
      } catch {
        if (!signal.aborted) setFeedback("list");
      } finally {
        loading = false;
      }
    };
    const timer = window.setInterval(refresh, 15_000);
    panel.addEventListener("toggle", refresh, { signal });
    document.addEventListener("visibilitychange", refresh, { signal });
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [busy, environmentId, projectId, issuedId, watchList]);
  const ready = direct ? !!connection.origin : /^[a-f0-9]{64}$/.test(recipient.trim());
  const invalidRecipient = !!recipient.trim() && !ready;
  const run = async (action: "create" | "list" | "revoke", inviteId?: string) => {
    if (disabled || busy || (action === "create" && !ready)) return;
    setBusy(true);
    if (action !== "list") setFeedback(undefined);
    if (action === "create" || (action === "revoke" && issued?.invitation.inviteId === inviteId))
      setIssued(undefined);
    try {
      const origin = action === "create" && direct ? connection.origin : null;
      const result = await send(environmentId, {
        action: origin ? "connect" : action,
        projectId,
        inviteId,
        ...(action === "create"
          ? { ...(!origin ? { recipient: recipient.trim() } : {}), role, duration: term }
          : {}),
        ...(action === "create" && role === "pm" ? { submitWork } : {}),
      });
      if (action === "create") {
        const receipt = create(result);
        if (
          receipt.invitation.projectId !== projectId ||
          receipt.invitation.role !== role ||
          (role === "pm" && !!receipt.invitation.submitWork !== submitWork) ||
          !/^[-_a-zA-Z0-9]{43}$/.test(receipt.token) ||
          (origin
            ? !receipt.pairing ||
              !/^factory-connect-[-_a-zA-Z0-9]{43}$/.test(receipt.pairing.credential) ||
              Date.parse(receipt.pairing.expiresAt) !== receipt.invitation.expiresAtMs
            : !!receipt.pairing || !recipient.trim().endsWith(receipt.invitation.recipientSuffix))
        )
          throw new Error();
        setPending(undefined);
        if (membershipTerm(receipt.invitation.guestDurationMs) !== term) {
          setFeedback("duration");
          return;
        }
        setIssued({
          ...receipt,
          link:
            origin && receipt.pairing
              ? teamLink(origin, receipt.pairing.credential, receipt.token)
              : invitationLink(environmentId, receipt.token),
        });
        setRecipient("");
      } else if (action === "list") {
        applyList(result);
        setFeedback(undefined);
      } else {
        revoke(result);
        if (!listed) setFeedback("revoked");
        setPending((rows) => rows?.filter((i) => i.inviteId !== inviteId));
      }
    } catch {
      if (action !== "list") setPending(undefined);
      setFeedback(
        action === "list" ? "list" : action === "create" && direct ? "connect" : "action",
      );
    } finally {
      setBusy(false);
    }
  };
  const revokeButton = (inviteId: string) => (
    <Button
      size="compact"
      variant="outline"
      disabled={disabled || busy}
      onClick={() => void run("revoke", inviteId)}
    >{gt`Revoke invitation`}</Button>
  );

  return (
    <details id="factory-invite" ref={details} className="space-y-2 border-t border-border pt-3">
      <summary className="cursor-pointer font-semibold">{gt`Invite a teammate`}</summary>
      {connection.explainLocalAddress && (
        <p>{gt`Other computers can’t reach this address. Open Anduril at its private network or HTTPS address to invite someone. If needed, ask the person running Anduril to add --lan to the server start command on a trusted network, or enable Network access in the desktop app.`}</p>
      )}
      {connection.available && (
        <div className="flex flex-wrap gap-2">
          <Button
            size="compact"
            disabled={busy || disabled}
            variant={direct ? "default" : "outline"}
            aria-pressed={direct}
            onClick={() => {
              setById(false);
              setRecipient("");
              setFeedback(undefined);
            }}
          >{gt`New computer`}</Button>
          <Button
            size="compact"
            disabled={busy || disabled}
            variant={direct ? "outline" : "default"}
            aria-pressed={!direct}
            onClick={() => {
              setById(true);
              setFeedback(undefined);
            }}
          >{gt`Already connected`}</Button>
        </div>
      )}
      {direct ? (
        <>
          <p>{gt`Keep Anduril open. Send one private link per person. They can join in a browser on the same trusted network.`}</p>
          {connection.localOnly ? (
            <Button
              size="compact"
              disabled={disabled || connection.status === "saving"}
              onClick={() => void connection.enable()}
            >
              {connection.status === "saving" ? gt`Restarting…` : gt`Enable network access`}
            </Button>
          ) : !connection.origin && !connection.loading ? (
            <p role="status">{gt`Check the network connection on this computer and try again.`}</p>
          ) : null}
          {connection.status === "failed" && (
            <p role="alert">{gt`Could not update network access`}</p>
          )}
          <p className="text-muted-foreground">{gt`Anyone with the link can read chats and run agents across this computer's projects. Manage devices in Settings → Access.`}</p>
        </>
      ) : (
        <p>{gt`Ask the recipient for their invitation ID from Settings → Access on this machine. The link is single-use and expires in 24 hours. Creating a new link replaces any pending invitation for that person and role.`}</p>
      )}
      <fieldset disabled={busy || disabled} className="flex flex-wrap items-end gap-2">
        {!direct && (
          <label className="min-w-0 grow basis-64">
            {gt`Invitation ID`}
            <Input
              value={recipient}
              autoComplete="off"
              aria-invalid={invalidRecipient}
              onChange={(e) => setRecipient(e.target.value)}
            />
          </label>
        )}
        <label>
          {gt`Project role`}
          <select
            className="block rounded border bg-background p-1"
            value={role}
            onChange={(e) => setRole(e.target.value === "pm" ? "pm" : "developer")}
          >
            <option value="developer">{gt`Developer`}</option>
            <option value="pm">{gt`Project manager`}</option>
          </select>
        </label>
        <label>
          {gt`Membership duration`}
          <select
            className="block rounded border bg-background p-1"
            value={term}
            onChange={(e) => setTerm(e.target.value)}
          >
            <option value="day">{gt`24 hours`}</option>
            <option value="week">{gt`7 days`}</option>
            <option value="permanent">{gt`No expiry`}</option>
          </select>
        </label>
        {role === "pm" && (
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={submitWork}
              onChange={(event) => setSubmitWork(event.target.checked)}
            />
            {gt`Can submit work to this project`}
          </label>
        )}
        {rolePermissions && (
          <p className="basis-full">
            <strong>{invitationRole(role, gt)}</strong> · {rolePermissions(role)}
          </p>
        )}
        {role === "pm" && pmManagesIntake && (
          <p>{gt`The PM role includes Manage intake. PMs with Read requests can still submit work after clearing this checkbox.`}</p>
        )}
        {role === "pm" && (submitWork || pmManagesIntake) && pmRequestWarning && (
          <p role="alert">{pmRequestWarning}</p>
        )}
        <Button
          size="compact"
          disabled={!ready}
          onClick={() => void run("create")}
        >{gt`Create invitation`}</Button>
        <Button
          size="compact"
          variant="outline"
          onClick={() => void run("list")}
        >{gt`Pending invitations`}</Button>
      </fieldset>
      {invalidRecipient && (
        <p role="alert">{gt`Paste the complete invitation ID from Settings → Access.`}</p>
      )}
      <p className="text-muted-foreground">{gt`Timed memberships grant the full selected role from acceptance. Review its permissions above before sending.`}</p>
      {refreshFailed && (
        <p role="alert">{gt`Could not check invitations. Select Pending invitations to try again.`}</p>
      )}
      {issued && !refreshFailed && (
        <div className="space-y-1 rounded border p-2">
          <p>
            {invitationRole(issued.invitation.role, gt)} ·{" "}
            {duration(issued.invitation.guestDurationMs, gt)} · …{issued.invitation.recipientSuffix}
            {submissionLabel(issued.invitation, gt)}
          </p>
          <InvitationField
            key={issued.invitation.inviteId}
            value={issued.link}
            label={gt`Invitation link or code`}
            action={gt`Copy invitation`}
          />
          <Button
            size="compact"
            variant="ghost"
            onClick={() => setIssued(undefined)}
          >{gt`Hide invitation`}</Button>
          {!listed && revokeButton(issued.invitation.inviteId)}
          {issued.pairing ? (
            <p>{gt`Open once in a browser. Finish joining before ${{ time: new Date(issued.pairing.expiresAt).toLocaleTimeString() }}.`}</p>
          ) : (
            <p>{gt`Share privately. This is the only time the link is shown. Recipients can also paste it into Settings → Access.`}</p>
          )}
        </div>
      )}
      {!refreshFailed && pending?.length === 0 && (
        <p role="status">{gt`No pending invitations.`}</p>
      )}
      {!refreshFailed &&
        pending?.map((i) => (
          <div className="flex flex-wrap items-center justify-between gap-2" key={i.inviteId}>
            <span>
              …{i.recipientSuffix} · {invitationRole(i.role, gt)} ·{" "}
              {duration(i.guestDurationMs, gt)} · {gt`Link expires`}{" "}
              {new Date(i.expiresAtMs).toLocaleString()}
              {submissionLabel(i, gt)}
            </span>
            {revokeButton(i.inviteId)}
          </div>
        ))}
      {feedback === "revoked" && <p role="status">{gt`Invitation revoked.`}</p>}
      {feedback === "duration" && (
        <p role="alert">{gt`The membership duration differs from your selection. Open Pending invitations and revoke the incorrect invitation.`}</p>
      )}
      {feedback === "connect" && (
        <p role="alert">{gt`Could not confirm the link. Check pending invitations. For single sign-on, use Already connected.`}</p>
      )}
      {feedback === "action" && (
        <p role="alert">{gt`Action unconfirmed. Check your project ownership and invitation ID, then refresh pending invitations.`}</p>
      )}
    </details>
  );
}

export function JoinProject({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const location = useLocation();
  const primary = usePrimaryEnvironmentId();
  const hash = (location.search.machine ?? primary) === environmentId ? location.hash : "";
  const routeKey = location.state.__TSR_key;
  const [entry, setEntry] = useState({ routeKey, hash, formKey: 0, held: false });
  if (entry.routeKey !== routeKey || entry.hash !== hash) {
    // Removing a consumed code must keep the result or replacement the recipient just entered.
    const cleared = entry.hash.startsWith("factory-invite=") && hash === "factory-join";
    setEntry({
      routeKey,
      hash,
      formKey: cleared ? entry.formKey : entry.formKey + 1,
      held: cleared && entry.held,
    });
  }
  const canJoin = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const caller = useEnvironmentQuery(factoryRolesEnvironment.whoami({ environmentId, input: {} }));
  // A first owner claims the server instead; nobody can have invited them yet.
  const refusal = isRolesError(caller.failure) ? caller.failure : null;
  const newcomer =
    (refusal?.reason === "not_found" && !refusal.initialOwnerRequired) ||
    (caller.data && Object.values(caller.data.principal.rolesByProject).every((r) => !r.length));
  const opens = hash === "factory-join" || hash.startsWith("factory-invite=") || !!newcomer;
  // Accepting gives the newcomer a role; the card stays open on its confirmation.
  if (opens && !entry.held) setEntry({ ...entry, held: true });
  return (
    <details
      key={entry.formKey}
      id="factory-join"
      open={opens || entry.held || undefined}
      className="space-y-2 rounded-lg border border-border p-3 text-sm"
    >
      <summary className="cursor-pointer font-semibold">{gt`Join a Factory project`}</summary>
      {canJoin ? (
        <JoinProjectForm environmentId={environmentId} hash={hash} />
      ) : (
        <p role="status">
          {denied
            ? gt`This is a read-only connection. Ask the administrator for permission to operate.`
            : gt`Checking access…`}
        </p>
      )}
    </details>
  );
}

// The same check the Board makes before it offers New request.
function ReceiptRequest({
  environmentId,
  projectId,
  project,
  actorId,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  project: EnvironmentProject;
  actorId: SteeringAuthorId;
}) {
  const roster = useEnvironmentQuery(
    factoryRolesEnvironment.listProjectMembers({
      environmentId,
      input: { projectId, submissionFor: actorId },
    }),
  );
  const access = roster.data?.requestAccess;
  if (access?.steer !== "allowed" || access.approve !== "allowed") return null;
  return <StartFactoryRequest project={project} actorId={actorId} />;
}

function TeamReview({ token }: { token: string }) {
  const gt = useGT();
  const environmentId = usePrimaryEnvironmentId();
  const allowed = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  return (
    <section className="mx-auto mt-8 max-w-md space-y-4 rounded-xl border p-5 text-sm">
      <h2 className="text-lg font-semibold">{gt`Join a Factory project`}</h2>
      {environmentId && allowed ? (
        <JoinProjectForm
          key={environmentId}
          environmentId={environmentId}
          hash={"factory-invite=" + token}
          direct
        />
      ) : (
        <p role="status">
          {denied
            ? gt`This link didn't work. Ask the project owner for a new one.`
            : gt`Checking access…`}
        </p>
      )}
    </section>
  );
}

export function TeamInvitationReview({ children }: { children?: React.ReactNode }) {
  const hash = useLocation({ select: (location) => location.hash });
  const token = /^factory-team=([-a-zA-Z0-9_]{43})$/.exec(hash)?.[1];

  // Removing the secret from browser history must leave the review mounted for its receipt.
  const [review, setReview] = useState(token);
  if (hash !== "factory-team" && review !== token) setReview(token);
  const active = token ?? (hash === "factory-team" ? review : undefined);
  if (active) return <TeamReview key={active} token={active} />;
  return children;
}

function JoinProjectForm({
  environmentId,
  hash,
  direct = false,
}: {
  environmentId: EnvironmentId;
  hash: string;
  direct?: boolean;
}) {
  const gt = useGT();
  const linked = hash.startsWith("factory-invite=");
  const [value, setValue] = useState(() => (linked ? readToken("#" + hash) || "#" + hash : ""));
  const [name, setName] = useState("");
  const [draftName, setDraftName] = useState("");
  const [profileStatus, setProfileStatus] = useState("");
  const [profile, setProfile] = useState<ReturnType<typeof identity>>();
  const [idCopied, setIdCopied] = useState<boolean>();
  const [preview, setPreview] = useState<ReturnType<typeof inspect>>();
  const [confirmed, setConfirmed] = useState<
    ReturnType<typeof accept> | { projectId: ProjectId }
  >();
  const projectId = preview?.invitation.projectId ?? confirmed?.projectId;
  const project = useProject(projectId ? scopeProjectRef(environmentId, projectId) : null);
  const workspaceLink = projectId && (
    <Link {...factoryLocation(environmentId, projectId)} className="text-info underline">
      {gt`Open Factory workspace`}
    </Link>
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<
    "identity" | "unavailable" | "failed" | "duration" | "denied"
  >();
  const [ended, setEnded] = useState<"invalid" | "expired" | "used" | "revoked">();
  const wrongMachine =
    value.includes("#factory-invite=") &&
    URL.parse(value.trim(), window.location.href)
      ?.searchParams.getAll("machine")
      .some((id) => id !== environmentId);
  const token = wrongMachine ? "" : readToken(value);
  const invalidCode = !!value.trim() && !token;
  const replaceCode = (next: string) => {
    setValue(next);
    setPreview(undefined);
    if (
      linked &&
      (window.location.hash === "#" + hash ||
        (direct && window.location.hash === "#factory-team=" + token))
    )
      window.history.replaceState(
        window.history.state,
        "",
        direct ? "#factory-team" : "#factory-join",
      );
  };
  const clearAccount = () => {
    replaceCode("");
    setConfirmed(undefined);
    setName("");
    setProfile(undefined);
    setDraftName("");
    setProfileStatus("");
  };
  const handleAccessDenial = (error: unknown) => {
    if (!(error instanceof Error) || (error.cause !== 401 && error.cause !== 403)) return false;
    clearAccount();
    setError("denied");
    return true;
  };
  const invalidCharacters = /[\p{Cc}\p{Cf}]/u;
  const invalidName = !preview?.displayName && invalidCharacters.test(name.trim());
  const invalidDraft = invalidCharacters.test(draftName.trim());
  const nameHint = gt`Remove control or invisible formatting characters from your display name. Try typing it again.`;
  const run = async (
    action: "identity" | "inspect" | "accept",
    conflict = false,
    copyId = false,
  ) => {
    if (busy || (action !== "identity" && !token)) return;
    setBusy(true);
    setError(undefined);
    try {
      if (action === "identity") {
        setProfile(undefined);
        const current = identity(await send(environmentId, { action }));
        const accountChanged =
          (profile &&
            (profile.actorId !== current.actorId || profile.recipient !== current.recipient)) ||
          (preview && !current.recipient.endsWith(preview.invitation.recipientSuffix)) ||
          (confirmed &&
            ("actorId" in confirmed ? confirmed.actorId !== current.actorId : !profile));
        if (accountChanged) {
          clearAccount();
          if (conflict) {
            setError("identity");
            return;
          }
        } else if (preview?.displayName && current.displayName) {
          setName(current.displayName);
        }
        setIdCopied(
          copyId ? await writeTextToClipboard(current.recipient).catch(() => false) : undefined,
        );
        setProfile(current);
        if (!conflict) setDraftName(memberDisplayName(current) ?? "");
        setProfileStatus(
          !conflict
            ? ""
            : current.displayName === draftName.trim()
              ? gt`Display name updated across your Factory projects.`
              : gt`Your display name changed elsewhere. Review the current name before saving your draft.`,
        );
        return;
      }
      if (action === "inspect") {
        const result = inspect(await send(environmentId, { action, token }));
        if (!membershipTerm(result.invitation.guestDurationMs)) {
          replaceCode("");
          setError("duration");
          return;
        }
        if (profile && !profile.recipient.endsWith(result.invitation.recipientSuffix))
          setProfile(undefined);
        setPreview(result);
        setName(result.displayName ?? "");
        return;
      }
      if (!preview || !name.trim()) return;
      const result = accept(await send(environmentId, { action, token, displayName: name.trim() }));
      if (
        result.projectId !== preview.invitation.projectId ||
        result.role !== preview.invitation.role ||
        !!result.submitWork !== !!preview.invitation.submitWork
      )
        throw new Error();
      setConfirmed(result);
      replaceCode("");
      setProfile(undefined);
    } catch (error) {
      if (handleAccessDenial(error)) return;
      if (action === "identity") {
        setError("identity");
      } else if (error instanceof Error && existingMember(error.cause)) {
        setConfirmed({ projectId: error.cause.projectId });
        replaceCode("");
      } else if (error instanceof Error && unavailable(error.cause)) {
        replaceCode("");
        setEnded(error.cause.reason);
        setError("unavailable");
      } else setError("failed");
    } finally {
      setBusy(false);
    }
  };
  const opened = useRef(false);
  const reviewLink = useEffectEvent(() => {
    if (opened.current || !linked || !token) return;
    opened.current = true;
    void run("inspect");
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Opening an invitation link asks the server for that invitation's review.
  useEffect(() => reviewLink(), []);
  return (
    <>
      {!direct && (
        <>
          <p>{gt`Connect to the project’s machine first. Give the owner your invitation ID, then review the invitation here.`}</p>
          <Button
            size="compact"
            disabled={busy}
            variant="outline"
            onClick={() => void run("identity", false, true)}
          >{gt`Copy my invitation ID`}</Button>
          {error === "identity" && (
            <p role="alert">{gt`Could not load your invitation ID. Check your connection and Factory sign-in on this machine, then try again.`}</p>
          )}
          {profile && (
            <div>
              <InvitationField
                key={profile.recipient}
                value={profile.recipient}
                label={gt`My invitation ID`}
                action={gt`Copy ID`}
                {...(idCopied === undefined ? {} : { copied: idCopied })}
              />
              {profile.sessionBound && (
                <p>{gt`This ID and any membership are tied to this sign-in. Use this same session to join.`}</p>
              )}
              {profile.actorId && (
                <div className="mt-3 space-y-2">
                  <p>
                    {memberName(profile, gt)} · <code>{profile.actorId}</code>
                  </p>
                  <label>
                    {gt`Factory display name`}
                    <Input
                      maxLength={80}
                      value={draftName}
                      aria-invalid={invalidDraft}
                      disabled={busy}
                      onChange={(e) => {
                        setDraftName(e.target.value);
                        setProfileStatus("");
                      }}
                    />
                  </label>
                  {invalidDraft && <p role="alert">{nameHint}</p>}
                  <Button
                    size="compact"
                    variant="outline"
                    disabled={
                      busy ||
                      invalidDraft ||
                      !draftName.trim() ||
                      draftName.trim() === profile.displayName
                    }
                    onClick={async () => {
                      setBusy(true);
                      try {
                        const next = identity(
                          await send(environmentId, {
                            action: "profile",
                            expectedActorId: profile.actorId,
                            previousName: profile.displayName,
                            displayName: draftName.trim(),
                          }),
                        );
                        if (
                          next.actorId !== profile.actorId ||
                          next.displayName !== draftName.trim()
                        )
                          throw new Error();
                        setProfile(next);
                        if (preview?.displayName) setName(next.displayName);
                        setProfileStatus(gt`Display name updated across your Factory projects.`);
                      } catch (error) {
                        if (handleAccessDenial(error)) return;
                        if (error instanceof Error && profileChanged(error.cause)) {
                          await run("identity", true);
                        } else {
                          setProfileStatus(
                            gt`Could not save. Reload your invitation ID and check your name.`,
                          );
                        }
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >{gt`Save display name`}</Button>
                  {profileStatus && <p role="status">{profileStatus}</p>}
                </div>
              )}
            </div>
          )}
          <label className="block">
            {gt`Invitation link or code`}
            <Input
              disabled={busy}
              autoComplete="off"
              type="password"
              aria-invalid={invalidCode}
              value={value}
              onChange={(e) => {
                replaceCode(e.target.value);
                setError(undefined);
                setConfirmed(undefined);
              }}
            />
          </label>
        </>
      )}
      {wrongMachine ? (
        <p role="alert">{gt`This invitation is for another machine. Select that environment in Access and paste the link again.`}</p>
      ) : invalidCode ? (
        <p role="alert">{gt`Paste the complete invitation link or code from the project owner.`}</p>
      ) : null}
      {direct && !preview && !error && !confirmed && <p role="status">{gt`Checking access…`}</p>}
      {!preview ? (
        (!direct || (error && token)) && (
          <Button
            disabled={busy || !token}
            size="compact"
            onClick={() => void run("inspect")}
          >{gt`Review invitation`}</Button>
        )
      ) : (
        <div className="space-y-2">
          <p>
            {(project?.title ?? preview.projectName) ? (
              <strong>{project?.title ?? preview.projectName}</strong>
            ) : (
              preview.invitation.projectId
            )}{" "}
            · {invitationRole(preview.invitation.role, gt)} ·{" "}
            {duration(preview.invitation.guestDurationMs, gt)}
            {submissionLabel(preview.invitation, gt)}
          </p>
          <label className="block">
            {gt`Display name`}
            <Input
              maxLength={80}
              value={name}
              aria-invalid={invalidName}
              disabled={busy || !!preview.displayName}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          {invalidName && <p role="alert">{nameHint}</p>}
          <Button
            size="compact"
            disabled={busy || invalidName || !name.trim()}
            onClick={() => void run("accept")}
          >{gt`Accept invitation`}</Button>
        </div>
      )}
      {confirmed && (
        <p role="status">
          {"role" in confirmed ? (
            <>
              {gt`Joined ${project?.title ?? confirmed.projectId} as ${invitationRole(confirmed.role, gt)}.`}{" "}
              {confirmed.expiresAtMs !== null
                ? gt`Access ends ${new Date(confirmed.expiresAtMs).toLocaleString()}.`
                : null}
            </>
          ) : (
            gt`You already have this role. Ask a project owner to change your access in Team.`
          )}{" "}
          {workspaceLink}
        </p>
      )}
      {confirmed && "role" in confirmed && confirmed.role === "pm" && project && (
        <ReceiptRequest
          environmentId={environmentId}
          projectId={confirmed.projectId}
          project={project}
          actorId={SteeringAuthorId.make(confirmed.actorId)}
        />
      )}
      {error && error !== "identity" && (
        <p role="alert">
          {error === "denied" ? (
            gt`Check your Factory sign-in. Ask the server administrator for permission to operate on this machine, then try again.`
          ) : error === "duration" ? (
            gt`This membership duration is unsupported. Please ask a project owner for a new invitation.`
          ) : error === "unavailable" && ended === "expired" ? (
            gt`This invitation expired. Ask a project owner for a new invitation.`
          ) : error === "unavailable" && ended === "used" ? (
            gt`This invitation was already used. Open Factory from the project if you accepted it, or ask a project owner for a new invitation.`
          ) : error === "unavailable" && ended === "revoked" ? (
            gt`This invitation was revoked. Ask a project owner for a new invitation.`
          ) : error === "unavailable" && ended === "invalid" ? (
            gt`This invitation link is incomplete or mistyped. Paste the complete link or code from the project owner.`
          ) : error === "unavailable" ? (
            gt`This invitation is unavailable. Check the machine and sign-in. If they are correct, ask a project owner for a new invitation.`
          ) : preview ? (
            <>
              {gt`We couldn’t confirm whether you joined. Check your project access before trying again.`}{" "}
              {workspaceLink}
            </>
          ) : (
            gt`Could not confirm access. Check the machine and sign-in used for your invitation ID. The invitation may have expired, been revoked or already been used.`
          )}
        </p>
      )}
    </>
  );
}

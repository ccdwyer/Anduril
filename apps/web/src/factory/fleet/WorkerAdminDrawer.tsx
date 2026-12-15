import {
  LOCAL_COORDINATOR_WORKER_ID,
  NonNegativeInt,
  TrimmedNonEmptyString,
  type EnvironmentId,
  type ExecutionEnvironmentPlatformOs,
  type FactoryFleetDrainWorkerInput,
  type FactoryFleetResumeWorkerInput,
  type FactoryFleetEnrollWorkerInput,
  type FactoryFleetEnrollWorkerResult,
  type FactoryFleetGetSchedulerStateResult,
  type FactoryFleetReissueWorkerSetupInput,
  type FactoryFleetListWorkersResult,
  type FactoryFleetRevokeWorkerInput,
  type FactoryFleetUpdateLabelsInput,
  type WorkerCapability,
  type WorkerDescriptor,
  type WorkerIsolationMode,
  type WorkerOs,
  type ProjectId,
} from "@t3tools/contracts";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Equal from "effect/Equal";
import { useGT } from "gt-react";
import { useId, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Textarea } from "../../components/ui/textarea";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useNowSecond } from "../../hooks/useNowSecond";
import { randomUUID } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { factoryAuthoringEnvironment } from "../authoring/authoringRpc";
import { ProjectLeaseCount, WorkerHealth, projectChecksByWorker } from "./FleetStatusPanel";
import {
  type PendingCheck,
  type RegisteredCheck,
  RegisterChecks,
  RegisteredChecks,
  RouteCheck,
  type RouteCheckInput,
  type RouteCheckOutcome,
} from "./RegisterChecks";
import { WorkerCopy, focusManualCopy } from "./WorkerCopy";
import { isLocalCoordinator, localWorkerLauncher } from "./workerCommand";

export interface WorkerAdminDrawerProps {
  readonly environmentId?: EnvironmentId;
  readonly snapshotAtMs?: number;
  readonly serverOffsetMs?: number;
  readonly expired?: boolean;
  readonly projectId?: ProjectId;
  readonly coordinatorUrl?: string | null;
  readonly localWorkerScript?: string | undefined;
  readonly coordinatorOs?: ExecutionEnvironmentPlatformOs | undefined;
  readonly checkSetup?: FactoryFleetListWorkersResult["checkSetup"];
  readonly held?: NonNullable<FactoryFleetListWorkersResult["health"]>["held"];
  readonly repositoryConfirmed?: boolean | undefined;
  readonly projectCheckLeases?: FactoryFleetGetSchedulerStateResult["projectCheckLeases"];
  readonly repository?: string | undefined;
  readonly refreshing?: boolean;
  readonly workers: ReadonlyArray<WorkerDescriptor>;
  /** Operator-only gate derived from server-side `ProjectPrincipal`. */
  readonly canManageFleet: boolean;
  readonly defaultOpen?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly onEnrollWorker?: (
    input: FactoryFleetEnrollWorkerInput,
  ) => void | FactoryFleetEnrollWorkerResult | Promise<void | FactoryFleetEnrollWorkerResult>;
  /** Replaces a lost or expired one-time setup command; the new code is never stored. */
  readonly onReissueSetup?: (
    input: FactoryFleetReissueWorkerSetupInput,
  ) => Promise<FactoryFleetEnrollWorkerResult>;
  readonly onUpdateLabels?: (input: FactoryFleetUpdateLabelsInput) => void | Promise<void>;
  readonly onDrainWorker?: (input: FactoryFleetDrainWorkerInput) => void | Promise<void>;
  readonly onResumeWorker?: (input: FactoryFleetResumeWorkerInput) => void | Promise<void>;
  readonly onRevokeWorker?: (input: FactoryFleetRevokeWorkerInput) => void | Promise<void>;
  /** Present only for project owners. Resolves to an error detail, or null once registered. */
  readonly onRegisterCheck?: (check: PendingCheck, scriptRelPath: string) => Promise<string | null>;
  readonly onRemoveCheck?: (check: RegisteredCheck) => Promise<string | null>;
  /** Server owner only. Resolves to an error detail, or whether the server setting overrides the route. */
  readonly onRouteCheck?: (input: RouteCheckInput) => Promise<RouteCheckOutcome>;
}

const DEFAULT_MAC_CAPABILITIES =
  "os.macos, browser.chromium, ios.simulator, node.build, xcode.build, capture.window";
const DEFAULT_LINUX_CAPABILITIES = "os.linux, browser.chromium, node.build";
const DEFAULT_WINDOWS_CAPABILITIES = "os.windows, browser.chromium, node.build";

function revealWorkerActions(panel: HTMLDivElement | null) {
  panel?.scrollIntoView({ block: "nearest" });
}

function SetupExpiry({ deadline }: { deadline: number }) {
  const gt = useGT();
  const left = Math.max(0, Math.floor((deadline - useNowSecond()) / 1_000));
  const time = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  return <span className="tabular-nums">{gt`Expires ${{ time }} · one use`}</span>;
}

function revision(worker: WorkerDescriptor) {
  return JSON.stringify([
    worker.workerId,
    worker.enrolledAtMs,
    worker.hostName,
    worker.status,
    worker.allowedProjectIds,
    worker.labels,
  ]);
}

function useWorkerDrafts(revisions: ReadonlySet<string>) {
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  if (Object.keys(drafts).some((key) => !revisions.has(key))) {
    setDrafts(Object.fromEntries(Object.entries(drafts).filter(([key]) => revisions.has(key))));
  }
  return [drafts, setDrafts] as const;
}

function editableLabels(worker: WorkerDescriptor) {
  return Object.entries(worker.labels)
    .filter(([key]) => key !== "dispatch")
    .map(([key, value]) => `${key}=${value}`)
    .join(", ");
}

function parseLabels(raw: string): Record<string, string> | null {
  if (!raw.trim()) return {};
  const result: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) return null;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (!key || !value || Object.hasOwn(result, key) || Object.hasOwn(Object.prototype, key))
      return null;
    result[key] = TrimmedNonEmptyString.make(value);
  }
  return result;
}

function validCapabilityTag(os: WorkerOs, tag: string) {
  return (
    /^[a-zA-Z0-9][a-zA-Z0-9._:+-]{0,95}$/.test(tag) &&
    (!tag.startsWith("os.") || tag === `os.${os}`) &&
    (os !== "windows" || DEFAULT_WINDOWS_CAPABILITIES.split(", ").includes(tag))
  );
}

function parseCapabilities(raw: string): Array<WorkerCapability> {
  return raw
    .split(",")
    .map((cap) => cap.trim())
    .filter((cap) => cap.length > 0)
    .map((cap) => TrimmedNonEmptyString.make(cap));
}

function CoordinatorSettings({
  environmentId,
  projectId,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState("");
  const checks = useEnvironmentQuery(
    open
      ? factoryAuthoringEnvironment.listTrustedActions({
          environmentId,
          input: { projectId },
        })
      : null,
  );
  const routes =
    checks.error || checks.isPending
      ? []
      : (checks.data?.actions ?? [])
          .filter(
            ({ actionId }) =>
              actionId !== "review.codex" &&
              actionId !== "build.codex" &&
              /^[^\p{Cc}\s]{1,512}$/u.test(actionId),
          )
          .map(({ actionId, version, contentSha256, displayLabel, scriptRelPath }) => ({
            label: displayLabel + " · " + scriptRelPath + " · v" + version,
            json: JSON.stringify({
              projectId,
              actionId,
              version,
              contentSha256,
              capability: "node.build",
            }),
          }));
  const route = routes.find(({ json }) => json === selected);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)} className="space-y-2">
      <summary className="cursor-pointer font-medium">{gt`Prepare coordinator settings`}</summary>
      {open &&
        (checks.isPending ? (
          <p>{gt`Loading…`}</p>
        ) : checks.error ? (
          <div role="alert" className="space-y-1">
            <p>{gt`Could not load registered checks. Check the connection and your access to this project, then retry.`}</p>
            <Button type="button" size="compact" variant="outline" onClick={checks.refresh}>
              {gt`Retry`}
            </Button>
          </div>
        ) : routes.length ? (
          <>
            <select
              data-testid="worker-route-check"
              aria-label={gt`Choose a registered check`}
              value={route?.json ?? ""}
              onChange={(event) => setSelected(event.currentTarget.value)}
              className="w-full rounded border border-border bg-background p-1"
            >
              <option value="">{gt`Choose a registered check`}</option>
              {routes.map(({ json, label }) => (
                <option key={json} value={json}>
                  {label}
                </option>
              ))}
            </select>
            {route && (
              <>
                <p>{gt`For a trusted, read-only check, add this entry to the ANDURIL_FACTORY_REMOTE_CHECKS array on the server and restart the server. Change node.build if the check needs another capability.`}</p>
                <WorkerCopy key={route.json} kind="route" text={route.json} />
              </>
            )}
          </>
        ) : (
          <p>
            {gt`No check is registered yet. Commit the check script to the project, add its route to ANDURIL_FACTORY_REMOTE_CHECKS on the server and restart it, then register it here.`}{" "}
            <code className="select-all break-all">{projectId}</code>
          </p>
        ))}
    </details>
  );
}

/**
 * C1-1 Operator UI: collapsible fleet admin drawer providing enroll, label update, drain,
 * and revoke controls strictly gated to operators, alongside the explicit honest revocation note.
 */
function HeldJobs({ jobs, untilMs }: { readonly jobs: number; readonly untilMs: number }) {
  const gt = useGT();
  const passed = useDeadlinePassed(untilMs);
  if (passed) return null;
  const until = new Date(untilMs).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return (
    <p role="status" className="text-2xs text-warning-foreground">
      {gt`Queued jobs waiting for this worker: ${jobs}. Resume it to run them. Otherwise they stop waiting at ${until} and their steps fail.`}
    </p>
  );
}

export function WorkerAdminDrawer(props: WorkerAdminDrawerProps) {
  const gt = useGT();
  const nameOf = (worker: WorkerDescriptor) =>
    worker.workerId === LOCAL_COORDINATOR_WORKER_ID ? gt`This server` : worker.hostName;
  const {
    canManageFleet,
    defaultOpen = false,
    onEnrollWorker,
    onReissueSetup,
    onUpdateLabels,
    onDrainWorker,
    onResumeWorker,
    onRevokeWorker,
  } = props;

  const availabilityId = useId();
  const removeTrigger = useRef<HTMLButtonElement>(null);
  const [confirmation, setConfirming] = useState<{ key: string; until: number } | null>(null);
  const confirmationExpired = useDeadlinePassed(confirmation?.until ?? null);
  const confirming = confirmation?.key;

  const [notice, setNotice] = useState<{
    message: string;
    status: WorkerDescriptor["status"];
    snapshotAtMs: number | undefined;
    labels?: FactoryFleetUpdateLabelsInput["labels"];
  } | null>(null);
  const showNotice = (message: string, status: WorkerDescriptor["status"]) =>
    setNotice({ message, status, snapshotAtMs: props.snapshotAtMs });
  const [feedbackTarget, setFeedbackTarget] = useState<Pick<
    WorkerDescriptor,
    "workerId" | "enrolledAtMs"
  > | null>(null);
  const [open, setOpen] = useState(defaultOpen);
  const [lastRemoval, setLastRemoval] = useState<WorkerDescriptor["workerId"] | null>(null);
  const isHistory = (worker: WorkerDescriptor) =>
    worker.status === "revoked" && worker.workerId !== lastRemoval;
  const workers =
    open && canManageFleet
      ? props.workers.toSorted(
          (a, b) => Number(isHistory(a)) - Number(isHistory(b)) || b.enrolledAtMs - a.enrolledAtMs,
        )
      : props.workers;
  const [hostName, setHostName] = useState("");
  const url = props.coordinatorUrl ? URL.parse(props.coordinatorUrl) : null;
  const loopback = isLocalCoordinator(url);
  const localOs = loopback && props.coordinatorOs;
  const [selectedOs, setOs] = useState<WorkerOs | null>(null);
  const os = selectedOs ?? (localOs === "linux" || localOs === "windows" ? localOs : "macos");
  const [distributedProject, setDistributedProject] = useState<ProjectId | null>(
    props.projectId ?? null,
  );
  const distributed = !!props.projectId && props.projectId === distributedProject;
  const mode = distributed ? "distributed" : "interactive";
  const [customCapabilities, setCustomCapabilities] = useState<
    Partial<Record<typeof mode, string>>
  >({});
  const setCapabilitiesRaw = (value: string) =>
    setCustomCapabilities((current) => ({ ...current, [mode]: value }));
  const capabilitiesRaw =
    customCapabilities[mode] ??
    (distributed || !props.projectId
      ? `os.${os}, node.build`
      : os === "linux"
        ? DEFAULT_LINUX_CAPABILITIES
        : os === "windows"
          ? DEFAULT_WINDOWS_CAPABILITIES
          : DEFAULT_MAC_CAPABILITIES);
  const setup = distributed ? props.checkSetup : undefined;
  const requirements = setup && "capabilities" in setup ? setup.capabilities : [];
  const missingCapability =
    requirements.length > 0 &&
    !parseCapabilities(capabilitiesRaw).some((tag) => requirements.includes(tag));
  const needsManifest = missingCapability || (!!setup && "reason" in setup);
  const choices = missingCapability
    ? requirements.filter(
        (tag) =>
          validCapabilityTag(os, tag) &&
          (os !== "linux" || (tag !== "ios.simulator" && tag !== "xcode.build")),
      )
    : [];
  const [interactiveSlots, setInteractiveSlots] = useState("1");
  const [headlessByMode, setHeadlessByMode] = useState({ distributed: "1", interactive: "1" });
  const headlessSlots = headlessByMode[mode];
  const [isolationMode, setIsolationMode] = useState<WorkerIsolationMode>(
    "os_user_and_exclusive_slot",
  );
  const revisions = new Set(canManageFleet ? workers.map(revision) : []);
  const checks = projectChecksByWorker(props.projectCheckLeases, props.serverOffsetMs ?? 0);
  const [labelsByWorker, setLabelsByWorker] = useWorkerDrafts(revisions);
  const [reasonByWorker, setReasonByWorker] = useWorkerDrafts(revisions);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const mutationsDisabled = busyKey !== null || !!props.refreshing || !!props.expired;
  const [error, setError] = useState<string | { chosen: WorkerCapability | undefined } | null>(
    null,
  );
  const [issuedEnrollment, setIssuedEnrollment] = useState<
    | (Omit<FactoryFleetEnrollWorkerResult, "enrollmentToken"> & {
        listed: boolean;
        command: string;
        copied?: boolean;
      })
    | null
  >(null);

  if (confirming && (!revisions.has(confirming) || props.expired || confirmationExpired)) {
    setConfirming(null);
  }

  const clearToken = () => {
    setIssuedEnrollment(null);
  };

  // Enrollment can finish before listWorkers refreshes. Once the worker
  // appears, losing its scope or replacing its enrollment retires the secret.
  const setupDeadline = issuedEnrollment?.setupExpiresAtMs
    ? issuedEnrollment.setupExpiresAtMs - (props.serverOffsetMs ?? 0)
    : null;
  const setupExpired = useDeadlinePassed(setupDeadline);
  if (issuedEnrollment) {
    const current = workers.find((worker) => worker.workerId === issuedEnrollment.worker.workerId);
    if (
      !canManageFleet ||
      (issuedEnrollment.listed && !current) ||
      setupExpired ||
      current?.status === "revoked" ||
      current?.lastCheckInAtMs != null ||
      current?.setup?.used ||
      (current && current.enrolledAtMs !== issuedEnrollment.worker.enrolledAtMs)
    ) {
      clearToken();
    } else if (current && !issuedEnrollment.listed) {
      setIssuedEnrollment({ ...issuedEnrollment, listed: true });
    }
  }

  const handleOsChange = (nextOs: WorkerOs) => {
    setOs(nextOs);
    setCustomCapabilities({});
  };

  const copyCommand = async (command: string, credentialId: string) => {
    let copied = false;
    try {
      await navigator.clipboard.writeText(command);
      copied = true;
    } catch {
      // The command stays selectable if clipboard access is unavailable.
    }
    setIssuedEnrollment((current) =>
      current?.credentialId === credentialId ? { ...current, copied } : current,
    );
  };

  const interactive = distributed ? "0" : interactiveSlots;
  const validateSettings = (chosen?: WorkerCapability) => {
    if (distributed && !Number(headlessSlots)) {
      return { message: gt`Distributed checks require at least one headless slot.` };
    }
    const slots = [interactive, headlessSlots];
    const total = Number(interactive) + Number(headlessSlots);
    if (
      hostName.trim().length > 253 ||
      slots.some((value) => !/^\d+$/.test(value)) ||
      total < 1 ||
      total > 1024
    ) {
      return {
        message: gt`Use a host name up to 253 characters and 1–1024 total slots in whole numbers.`,
      };
    }
    const capabilities = parseCapabilities(capabilitiesRaw);
    if (chosen) capabilities.push(chosen);
    if (
      !capabilities.length ||
      capabilities.length > 64 ||
      new Set(capabilities).size !== capabilities.length ||
      capabilities.some((tag) => !validCapabilityTag(os, tag))
    ) {
      return {
        message: gt`Use up to 64 unique capability tags for the selected OS. Check the suggested defaults.`,
      };
    }
    if (
      os === "linux" &&
      capabilities.some((cap) => cap === "ios.simulator" || cap === "xcode.build")
    ) {
      return {
        message: gt`Linux workers are web-only and cannot advertise ios.simulator or xcode.build.`,
      };
    }
    return { capabilities };
  };

  const errorMessage =
    error && typeof error !== "string" ? validateSettings(error.chosen).message : error;
  if (errorMessage === undefined) setError(null);

  const setupOrigin =
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    !(url.protocol === "https:" || (url.protocol === "http:" && loopback))
      ? null
      : url.origin;

  // Shows the one-time command only in memory; a reload loses it and "Show a new command" replaces it.
  const showSetupCommand = async (
    enrolled: FactoryFleetEnrollWorkerResult,
    target: { projectId: ProjectId; os: WorkerOs; distributed: boolean; listed: boolean },
  ) => {
    const { enrollmentToken: code, setupExpiresAtMs, worker, credentialId } = enrolled;
    if (
      !setupOrigin ||
      !setupExpiresAtMs ||
      setupExpiresAtMs <= Date.now() + (props.serverOffsetMs ?? 0) ||
      !/^fws1_[A-Za-z0-9_-]{43}$/.test(code) ||
      worker.allowedProjectIds?.length !== 1 ||
      worker.allowedProjectIds[0] !== target.projectId
    )
      throw new Error("Invalid worker setup receipt.");
    const payload = Base64Url.encode(
      JSON.stringify({
        origin: setupOrigin,
        projectId: target.projectId,
        workerId: worker.workerId,
        code,
        ...(target.distributed && loopback ? { repository: props.repository } : {}),
        ...(!target.distributed ? { agent: true } : {}),
      }),
    );
    const script = enrolled.localWorkerScript ?? "";
    const local = loopback ? localWorkerLauncher(target.os, script) : undefined;
    const launcher = local ?? "scripts/factory/distributed/worker.mjs";
    const command = "node " + launcher + " --setup " + payload;
    setIssuedEnrollment({
      worker,
      credentialId,
      setupExpiresAtMs,
      listed: target.listed,
      command,
      ...(local ? { localWorkerScript: script } : {}),
    });
    await copyCommand(command, credentialId);
  };

  const handleEnroll = async (trigger: HTMLElement, chosen?: WorkerCapability) => {
    if (!canManageFleet || !onEnrollWorker || mutationsDisabled) return;
    setFeedbackTarget(null);
    setNotice(null);
    const projectId = props.projectId;
    if (!projectId || !setupOrigin) {
      setError(gt`Connect to the coordinator over HTTPS or a loopback IP before adding a worker.`);
      return;
    }
    const { capabilities } = validateSettings(chosen);
    if (!capabilities) {
      setError({ chosen });
      return;
    }
    const trimmedHost = hostName.trim() || `${os}-${randomUUID().slice(0, 6)}`;
    setError(null);
    clearToken();
    setBusyKey("enroll");
    try {
      const enrolled = await onEnrollWorker({
        oneTimeSetup: true,
        ...(loopback && os !== "windows" ? { useCoordinatorCheckout: true } : {}),
        allowedProjectIds: [projectId],
        hostName: TrimmedNonEmptyString.make(trimmedHost),
        os,
        capabilities,
        ...(distributed
          ? {
              labels: { dispatch: TrimmedNonEmptyString.make("distributed") },
            }
          : {}),
        interactiveSlotsTotal: NonNegativeInt.make(Number(interactive)),
        headlessSlotsTotal: NonNegativeInt.make(Number(headlessSlots)),
        isolationMode,
      });
      if (enrolled) {
        if (!trigger.isConnected) return;
        await showSetupCommand(enrolled, { projectId, os, distributed, listed: false });
        if (chosen) setCapabilitiesRaw(capabilities.join(", "));
      }
      setHostName("");
    } catch {
      setError(
        gt`Enrollment was not confirmed. Refresh the fleet and remove any incomplete enrollment for this worker before retrying.`,
      );
    } finally {
      setBusyKey(null);
    }
  };

  const handleReissueSetup = async (worker: WorkerDescriptor) => {
    if (!canManageFleet || !onReissueSetup || mutationsDisabled) return;
    setFeedbackTarget(worker);
    setNotice(null);
    const projectId = worker.allowedProjectIds?.length === 1 ? worker.allowedProjectIds[0] : null;
    if (!projectId || !setupOrigin) {
      setError(gt`Connect to the coordinator over HTTPS or a loopback IP before adding a worker.`);
      return;
    }
    setError(null);
    clearToken();
    setBusyKey(`reissue:${worker.workerId}`);
    try {
      const reissued = await onReissueSetup({
        workerId: worker.workerId,
        ...(loopback && worker.os !== "windows" ? { useCoordinatorCheckout: true } : {}),
      });
      if (reissued.worker.workerId !== worker.workerId) throw new Error("Wrong worker.");
      await showSetupCommand(reissued, {
        projectId,
        os: worker.os,
        distributed: worker.labels.dispatch === "distributed",
        listed: true,
      });
    } catch {
      setError(
        gt`No new command was issued. Refresh the fleet. If the worker already used its setup command, remove it and add it again.`,
      );
    } finally {
      setBusyKey(null);
    }
  };

  const handleUpdateLabels = async (worker: WorkerDescriptor) => {
    if (!canManageFleet || !onUpdateLabels || mutationsDisabled) return;
    setFeedbackTarget(worker);
    setNotice(null);
    const raw = labelsByWorker[revision(worker)] ?? editableLabels(worker);
    const labels = parseLabels(raw);
    if (!labels) {
      setError(gt`Enter unique key=value pairs separated by commas. No labels were saved.`);
      return;
    }
    setError(null);
    if (Object.hasOwn(labels, "dispatch")) {
      setError(gt`The dispatch label is reserved. Changing dispatch requires a new enrollment.`);
      return;
    }
    if (worker.labels.dispatch) labels.dispatch = worker.labels.dispatch;
    setBusyKey(`labels:${worker.workerId}`);
    try {
      await onUpdateLabels({
        workerId: worker.workerId,
        labels,
      });
      setNotice({
        message: gt`${worker.hostName} · Labels saved.`,
        status: worker.status,
        snapshotAtMs: props.snapshotAtMs,
        labels,
      });
    } catch {
      setError(
        gt`Change not confirmed. Refresh and verify the worker status and your permissions before retrying.`,
      );
    } finally {
      setBusyKey(null);
    }
  };

  const handleAvailability = async (worker: WorkerDescriptor) => {
    if (!canManageFleet || mutationsDisabled) return;
    const resuming = worker.status === "draining";
    if (resuming ? !onResumeWorker : !onDrainWorker || worker.status !== "active") return;
    const reason = (reasonByWorker[revision(worker)] ?? "").trim();
    setFeedbackTarget(worker);
    setError(null);
    setNotice(null);
    setConfirming(null);
    setBusyKey(`availability:${worker.workerId}`);
    try {
      if (resuming && onResumeWorker) {
        await onResumeWorker({ workerId: worker.workerId });
        showNotice(nameOf(worker) + " · " + gt`Resumed`, "active");
      } else if (!resuming && onDrainWorker) {
        await onDrainWorker({
          workerId: worker.workerId,
          ...(reason.length > 0 ? { reason } : {}),
        });
        showNotice(nameOf(worker) + " · " + gt`Paused. Running jobs can finish.`, "draining");
      }
      setReasonByWorker((prev) => ({ ...prev, [revision(worker)]: "" }));
    } catch {
      setError(
        gt`Change not confirmed. Refresh and verify the worker status and your permissions before retrying.`,
      );
    } finally {
      setBusyKey(null);
    }
  };

  const handleRevoke = async (worker: WorkerDescriptor) => {
    if (!canManageFleet || !onRevokeWorker || mutationsDisabled) return;
    const reason = reasonByWorker[revision(worker)]?.trim() || "operator_removed";
    setFeedbackTarget(worker);
    setError(null);
    setNotice(null);
    if (confirming !== revision(worker)) {
      setConfirming({ key: revision(worker), until: Date.now() + 60_000 });
      return;
    }
    setConfirming(null);
    if (issuedEnrollment?.worker.workerId === worker.workerId) clearToken();
    setLastRemoval(worker.workerId);
    setBusyKey(`revoke:${worker.workerId}`);
    try {
      await onRevokeWorker({
        workerId: worker.workerId,
        reason: TrimmedNonEmptyString.make(reason),
      });
      showNotice(worker.hostName + " · " + gt`Removed`, "revoked");
    } catch {
      setError(
        gt`Change not confirmed. Refresh and verify the worker status and your permissions before retrying.`,
      );
    } finally {
      setBusyKey(null);
    }
  };

  const feedbackWorker =
    feedbackTarget &&
    workers.find(
      (worker) =>
        worker.workerId === feedbackTarget.workerId &&
        worker.enrolledAtMs === feedbackTarget.enrolledAtMs,
    );
  if (
    notice &&
    (!feedbackWorker ||
      (props.snapshotAtMs !== notice.snapshotAtMs &&
        (feedbackWorker.status !== notice.status ||
          (notice.labels && !Equal.equals(notice.labels, feedbackWorker.labels)))))
  ) {
    setNotice(null);
  }
  const feedback =
    typeof errorMessage === "string" ? (
      <div
        ref={revealWorkerActions}
        role="alert"
        data-testid="worker-admin-error"
        className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-2xs text-destructive"
      >
        {errorMessage}
      </div>
    ) : notice && feedbackWorker?.status !== "revoked" ? (
      <p role="status">{notice.message}</p>
    ) : null;
  const removalNote = (
    <div
      data-testid="worker-revocation-honest-note"
      className="rounded-md border border-warning/40 bg-warning-surface px-2.5 py-2 text-2xs text-warning-foreground"
    >
      <strong>{gt`Pause before planned retirement.`}</strong>{" "}
      {gt`Removal ends access immediately and requests a wipe. Downloaded files cannot be cryptographically recalled. Verify cleanup and rotate exposed secrets.`}
    </div>
  );
  return (
    <section
      aria-label={gt`Worker administration`}
      data-testid="worker-admin-drawer"
      className="rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center justify-items-start gap-2">
        <Button
          size="sm-multiline"
          variant="ghost"
          type="button"
          data-testid="worker-admin-toggle"
          aria-expanded={open}
          disabled={busyKey !== null}
          onClick={() => {
            clearToken();
            setConfirming(null);
            setOpen(!open);
            props.onOpenChange?.(!open);
          }}
        >
          <span>{gt`Worker administration`}</span>
          <span aria-hidden="true">{open ? "▴" : "▾"}</span>
        </Button>
        <span className="rounded bg-muted px-2 py-1 text-muted-foreground">
          {canManageFleet ? gt`Operator` : gt`Read-only`}
        </span>
      </div>

      {open ? (
        <div className="mt-3 space-y-3">
          {!canManageFleet && removalNote}

          {!canManageFleet ? (
            <p
              data-testid="worker-admin-operator-only-notice"
              className="rounded-md border border-border bg-muted/40 px-2.5 py-2 text-2xs text-muted-foreground"
            >
              {gt`Adding, labelling, pausing and removing workers is restricted to operators and project owners.`}
            </p>
          ) : (
            <fieldset
              disabled={props.expired || busyKey !== null}
              className="min-w-0 space-y-3 [overflow-wrap:anywhere]"
            >
              <div
                data-testid="worker-admin-enroll-form"
                className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5"
              >
                {props.projectId && (
                  <p className="text-muted-foreground">{gt`Added workers run this project’s remote checks and remote agent steps. Every build still runs from This server: pausing This server holds queued builds, and they start on their own after Resume. Pausing or removing an added worker does not affect queued builds.`}</p>
                )}
                <details>
                  <summary className="cursor-pointer font-medium">{gt`Worker settings`}</summary>
                  <div className="mt-2 space-y-2">
                    <p className="text-muted-foreground">
                      {props.projectId
                        ? gt`Only for project ${props.projectId}. Advertise only tools installed on this host. Keep secrets out of labels and capabilities.`
                        : null}
                    </p>
                    {props.projectId && (
                      <div className="space-y-1">
                        <label className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={distributed}
                            onChange={(event) => {
                              setDistributedProject(
                                event.target.checked ? (props.projectId ?? null) : null,
                              );
                            }}
                          />
                          {gt`Distributed checks only`}
                        </label>
                        {distributed && (
                          <p className="text-2xs text-muted-foreground">{gt`Reserve this worker for headless remote checks. It won’t receive regular fleet work. Changing dispatch requires a new enrollment.`}</p>
                        )}
                      </div>
                    )}
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <label className="space-y-1">
                        <span className="block text-2xs text-muted-foreground">{gt`Host name`}</span>
                        <Input
                          size="compact"
                          nativeInput
                          type="text"
                          data-testid="enroll-hostname-input"
                          value={hostName}
                          onChange={(event) => setHostName(event.target.value)}
                          placeholder={gt`mac-runner-02`}
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="block text-2xs text-muted-foreground">{gt`OS`}</span>
                        <select
                          data-testid="enroll-os-select"
                          value={os}
                          onChange={(event) => handleOsChange(event.target.value as WorkerOs)}
                          className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
                        >
                          <option value="macos">macOS</option>
                          <option value="linux">{gt`Linux (React-Web only)`}</option>
                          <option value="windows">{gt`Windows (Interactive Browser)`}</option>
                        </select>
                      </label>
                      <label className="space-y-1">
                        <span className="block text-2xs text-muted-foreground">
                          {gt`Interactive slots`}
                        </span>
                        <Input
                          size="compact"
                          nativeInput
                          type="number"
                          min={0}
                          data-testid="enroll-interactive-slots-input"
                          disabled={distributed}
                          value={distributed ? "0" : interactiveSlots}
                          onChange={(event) => setInteractiveSlots(event.target.value)}
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="block text-2xs text-muted-foreground">
                          {gt`Headless slots`}
                        </span>
                        <Input
                          size="compact"
                          nativeInput
                          type="number"
                          min={distributed ? 1 : 0}
                          data-testid="enroll-headless-slots-input"
                          value={headlessSlots}
                          onChange={(event) =>
                            setHeadlessByMode({ ...headlessByMode, [mode]: event.target.value })
                          }
                        />
                      </label>
                    </div>

                    <label className="block space-y-1">
                      <span className="block text-2xs text-muted-foreground">
                        {gt`Capabilities (comma-separated)`}
                      </span>
                      <Input
                        size="compact"
                        nativeInput
                        type="text"
                        data-testid="enroll-capabilities-input"
                        value={capabilitiesRaw}
                        onChange={(event) => setCapabilitiesRaw(event.target.value)}
                      />
                    </label>

                    <label className="block space-y-1">
                      <span className="block text-2xs text-muted-foreground">{gt`Isolation mode`}</span>
                      <select
                        data-testid="enroll-isolation-select"
                        value={isolationMode}
                        onChange={(event) =>
                          setIsolationMode(event.target.value as WorkerIsolationMode)
                        }
                        className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
                      >
                        <option value="os_user_and_exclusive_slot">
                          {gt`OS user + exclusive slot`}
                        </option>
                        <option value="one_worker_per_project">{gt`One worker per project`}</option>
                      </select>
                    </label>
                  </div>
                </details>

                {distributed && Number(headlessSlots) > 1 && (
                  <p className="text-warning-foreground">{gt`The copied command runs one check at a time. Use one headless slot and add another worker for parallel checks.`}</p>
                )}
                {props.projectId && !distributed && (
                  <p className="text-muted-foreground">{gt`The setup command only saves credentials. Start your interactive agent with the private settings file shown in the terminal.`}</p>
                )}
                {loopback ? (
                  <p className="text-muted-foreground">
                    {gt`This command only works on the coordinator machine. To add another machine, open Factory over HTTPS.`}
                  </p>
                ) : null}
                {setup && "reason" in setup ? (
                  <p data-testid="worker-check-setup" className="text-muted-foreground">
                    {setup.reason === "invalid_routes"
                      ? gt`The server’s ANDURIL_FACTORY_REMOTE_CHECKS setting is invalid. Correct it and restart the server.`
                      : setup.reason === "not_registered"
                        ? props.onRegisterCheck
                          ? gt`Register the routed check below. Registered checks apply to every project on this server.`
                          : gt`Ask the server owner to register the routed check in Connections → Workers.`
                        : props.onRouteCheck
                          ? gt`No remote check is set up for this project. Set one up below. Workers pick it up without a server restart.`
                          : gt`No remote check is set up for this project. The server owner sets one up in Connections → Workers.`}{" "}
                    {gt`Until then, the copied command stops without using its setup code, unless this worker has its own approved manifest.`}
                  </p>
                ) : null}
                {setup?.pending?.length && props.onRegisterCheck ? (
                  <RegisterChecks
                    projectId={props.projectId}
                    repositoryConfirmed={props.repositoryConfirmed}
                    pending={setup.pending}
                    disabled={mutationsDisabled}
                    onRegister={props.onRegisterCheck}
                  />
                ) : null}
                {props.onRouteCheck &&
                props.environmentId &&
                props.projectId &&
                setup &&
                (!("reason" in setup) || setup.reason === "no_routes") ? (
                  <RouteCheck
                    environmentId={props.environmentId}
                    projectId={props.projectId}
                    disabled={mutationsDisabled}
                    collapsed={!("reason" in setup)}
                    repositoryConfirmed={props.repositoryConfirmed}
                    onRoute={props.onRouteCheck}
                  />
                ) : null}
                {setup && "reason" in setup ? null : choices.length ? (
                  <div data-testid="worker-check-setup" className="space-y-2">
                    <p className="text-muted-foreground">{gt`Choose a capability this machine supports. You’ll approve the executable in the terminal.`}</p>
                    <div className="grid justify-items-start gap-2">
                      {choices.map((tag) => (
                        <Button
                          key={tag}
                          size="sm-multiline"
                          type="button"
                          disabled={!onEnrollWorker || mutationsDisabled}
                          onClick={(event) => void handleEnroll(event.currentTarget, tag)}
                        >
                          <span>
                            {gt`Add worker and copy command`} · <code>{tag}</code>
                          </span>
                        </Button>
                      ))}
                    </div>
                  </div>
                ) : missingCapability ? (
                  <p data-testid="worker-check-setup" className="text-muted-foreground">
                    {gt`In Worker settings, add a capability this machine supports for the project’s checks.`}{" "}
                    <code>{requirements.join(", ")}</code>
                  </p>
                ) : null}

                {distributed && props.onRemoveCheck && props.environmentId && props.projectId ? (
                  <RegisteredChecks
                    key={setup && "reason" in setup ? setup.reason : "routed"}
                    environmentId={props.environmentId}
                    projectId={props.projectId}
                    disabled={mutationsDisabled}
                    reregister={setup && "capabilities" in setup ? setup.reregister : undefined}
                    onRemove={props.onRemoveCheck}
                  />
                ) : null}
                {setup &&
                "reason" in setup &&
                setup.reason === "no_routes" &&
                props.environmentId &&
                props.projectId &&
                !props.expired ? (
                  <CoordinatorSettings
                    environmentId={props.environmentId}
                    projectId={props.projectId}
                  />
                ) : null}
                <Button
                  size="sm-multiline"
                  variant={needsManifest ? "outline" : "default"}
                  type="button"
                  data-testid="enroll-submit-button"
                  disabled={!onEnrollWorker || mutationsDisabled}
                  onClick={(event) => void handleEnroll(event.currentTarget)}
                >
                  {busyKey === "enroll"
                    ? gt`Enrolling…`
                    : needsManifest
                      ? gt`Add preconfigured worker and copy command`
                      : gt`Add worker and copy command`}
                </Button>
                {!feedbackWorker && feedback}

                {issuedEnrollment !== null ? (
                  <div
                    data-testid="enroll-token-banner"
                    className="space-y-1.5 rounded-md border border-primary/40 bg-primary/5 p-2 text-2xs"
                  >
                    <div
                      key={issuedEnrollment.credentialId}
                      ref={revealWorkerActions}
                      className="flex flex-wrap items-center gap-2"
                    >
                      <strong className="text-foreground">
                        {issuedEnrollment.worker.hostName}
                      </strong>
                      <Button
                        size="compact"
                        variant="outline"
                        type="button"
                        data-testid="enroll-token-copy-button"
                        disabled={mutationsDisabled}
                        onClick={() =>
                          void copyCommand(issuedEnrollment.command, issuedEnrollment.credentialId)
                        }
                      >
                        {issuedEnrollment.copied ? gt`Copied` : gt`Copy command`}
                      </Button>
                      <Button
                        size="compact"
                        variant="outline"
                        type="button"
                        data-testid="enroll-token-dismiss-button"
                        onClick={clearToken}
                      >
                        {gt`Dismiss`}
                      </Button>
                      {setupDeadline !== null && <SetupExpiry deadline={setupDeadline} />}
                    </div>
                    {issuedEnrollment.copied === false && (
                      <p
                        role="alert"
                        className="text-destructive"
                      >{gt`Select the command and copy it manually.`}</p>
                    )}
                    <p>
                      {issuedEnrollment.localWorkerScript
                        ? gt`Run this command from any directory on this machine.`
                        : gt`Run this command in the Factory checkout on the worker.`}
                    </p>
                    {issuedEnrollment.copied === false ? (
                      <Textarea
                        key={issuedEnrollment.credentialId}
                        data-testid="worker-setup-command"
                        aria-label={gt`Copy command`}
                        readOnly
                        spellCheck={false}
                        ref={busyKey === "enroll" ? undefined : focusManualCopy}
                        onFocus={(event) => event.currentTarget.select()}
                        value={issuedEnrollment.command}
                      />
                    ) : (
                      <code
                        data-testid="worker-setup-command"
                        className="block select-all break-all rounded border border-border bg-background p-2 font-mono"
                      >
                        {issuedEnrollment.command}
                      </code>
                    )}
                  </div>
                ) : null}
              </div>

              {workers.length > 0 ? (
                <ul className="space-y-2" data-testid="worker-admin-controls-list">
                  {workers.map((worker) => {
                    const identity = nameOf(worker) + " · " + worker.workerId;
                    // Removing this server's own worker could never be undone, and it has no labels to route by.
                    const thisServer = worker.workerId === LOCAL_COORDINATOR_WORKER_ID;
                    const launcher = loopback
                      ? localWorkerLauncher(worker.os, props.localWorkerScript)
                      : undefined;
                    if (worker.status === "revoked") {
                      return (
                        <li
                          key={worker.workerId}
                          aria-label={identity}
                          data-testid={`worker-admin-row-${worker.workerId}`}
                          className="rounded-md border border-border p-2 text-2xs text-muted-foreground"
                        >
                          <span className="font-mono">{identity}</span>
                          {" · "}
                          <WorkerHealth
                            admin
                            launcher={launcher}
                            worker={worker}
                            serverOffsetMs={props.serverOffsetMs}
                            snapshotAtMs={props.snapshotAtMs}
                            expired={!!props.expired}
                          />
                          {feedbackWorker === worker && feedback}
                        </li>
                      );
                    }
                    const defaultLabels = editableLabels(worker);
                    const labelsValue = labelsByWorker[revision(worker)] ?? defaultLabels;
                    const reasonValue = reasonByWorker[revision(worker)] ?? "";
                    const availability = worker.status === "draining" ? gt`Resume` : gt`Pause`;

                    return (
                      <li
                        key={worker.workerId}
                        aria-label={identity}
                        data-testid={`worker-admin-row-${worker.workerId}`}
                        className="space-y-2 rounded-md border border-border bg-muted/15 p-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-mono font-semibold text-foreground">
                            {identity}
                          </span>
                          <span className="font-mono text-2xs text-muted-foreground">
                            <WorkerHealth
                              admin
                              launcher={launcher}
                              worker={worker}
                              serverOffsetMs={props.serverOffsetMs}
                              snapshotAtMs={props.snapshotAtMs}
                              expired={!!props.expired}
                            />
                            {worker.labels.dispatch === "distributed" &&
                              (worker.status === "draining" || checks.has(worker.workerId)) && (
                                <>
                                  {" "}
                                  · {gt`Project leases:`}{" "}
                                  {props.expired || !props.projectCheckLeases ? (
                                    gt`Unknown`
                                  ) : (
                                    <ProjectLeaseCount leases={checks.get(worker.workerId)} />
                                  )}
                                </>
                              )}
                          </span>
                          {worker.labels.dispatch && (
                            <span className="text-2xs text-muted-foreground">
                              {gt`Dispatch: ${worker.labels.dispatch}. Changing dispatch requires a new enrollment.`}
                            </span>
                          )}
                        </div>
                        {worker.status === "draining" &&
                          props.held
                            ?.filter((hold) => hold.workerId === worker.workerId)
                            .map((hold) => (
                              <HeldJobs
                                key={hold.workerId}
                                jobs={hold.jobs}
                                untilMs={hold.untilMs - (props.serverOffsetMs ?? 0)}
                              />
                            ))}

                        {onReissueSetup &&
                          worker.setup &&
                          !worker.setup.used &&
                          worker.lastCheckInAtMs === null && (
                            <Button
                              size="compact"
                              variant="outline"
                              type="button"
                              data-testid={`worker-reissue-button-${worker.workerId}`}
                              aria-label={gt`Show a new command` + " · " + identity}
                              disabled={mutationsDisabled}
                              onClick={() => void handleReissueSetup(worker)}
                            >
                              {busyKey === `reissue:${worker.workerId}`
                                ? gt`Issuing…`
                                : gt`Show a new command`}
                            </Button>
                          )}

                        {!thisServer && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <div className="min-w-36 flex-1">
                              <Input
                                size="compact"
                                nativeInput
                                type="text"
                                data-testid={`worker-labels-input-${worker.workerId}`}
                                value={labelsValue}
                                aria-label={gt`Labels for ${worker.workerId}`}
                                onChange={(event) => {
                                  if (feedbackWorker === worker && notice?.labels) setNotice(null);
                                  setLabelsByWorker((prev) => ({
                                    ...prev,
                                    [revision(worker)]: event.target.value,
                                  }));
                                }}
                                placeholder={gt`pool=primary, region=us-east`}
                              />
                            </div>
                            <Button
                              size="compact"
                              variant="outline"
                              type="button"
                              data-testid={`worker-labels-save-${worker.workerId}`}
                              aria-label={gt`Save labels` + " · " + identity}
                              disabled={
                                !onUpdateLabels ||
                                labelsValue === defaultLabels ||
                                mutationsDisabled
                              }
                              onClick={() => void handleUpdateLabels(worker)}
                            >
                              {gt`Save labels`}
                            </Button>
                          </div>
                        )}

                        <div className="flex flex-wrap items-center gap-1.5">
                          <div className="min-w-36 flex-1">
                            <Input
                              size="compact"
                              nativeInput
                              type="text"
                              data-testid={`worker-reason-input-${worker.workerId}`}
                              value={reasonValue}
                              aria-label={worker.workerId + " · " + gt`Reason (optional)`}
                              onChange={(event) => {
                                setConfirming(null);
                                setReasonByWorker((prev) => ({
                                  ...prev,
                                  [revision(worker)]: event.target.value,
                                }));
                              }}
                              placeholder={gt`Reason (optional)`}
                            />
                          </div>
                          {worker.status === "active" && (
                            <span
                              id={availabilityId + worker.workerId}
                              className="text-2xs text-muted-foreground"
                            >
                              {gt`Pause`} · {gt`Running jobs finish. No new work is assigned.`}
                            </span>
                          )}
                          <Button
                            size="compact"
                            variant="outline"
                            type="button"
                            data-testid={
                              worker.status === "draining"
                                ? `worker-resume-button-${worker.workerId}`
                                : `worker-drain-button-${worker.workerId}`
                            }
                            disabled={
                              mutationsDisabled ||
                              (worker.status === "draining"
                                ? !onResumeWorker
                                : !onDrainWorker || worker.status !== "active")
                            }
                            aria-describedby={
                              worker.status === "active"
                                ? availabilityId + worker.workerId
                                : undefined
                            }
                            aria-label={availability + " · " + identity}
                            onClick={() => void handleAvailability(worker)}
                          >
                            {availability}
                          </Button>
                          {!thisServer && (
                            <Button
                              size="compact"
                              variant="destructive-outline"
                              type="button"
                              data-testid={`worker-revoke-button-${worker.workerId}`}
                              ref={confirming === revision(worker) ? removeTrigger : null}
                              aria-label={gt`Remove…` + " · " + identity}
                              disabled={
                                confirming === revision(worker) ||
                                !onRevokeWorker ||
                                mutationsDisabled
                              }
                              onClick={() => void handleRevoke(worker)}
                            >
                              {gt`Remove…`}
                            </Button>
                          )}
                        </div>
                        {feedbackWorker === worker && feedback}
                        {confirming === revision(worker) ? (
                          <div
                            ref={revealWorkerActions}
                            className="space-y-2 rounded border border-destructive/40 p-2"
                          >
                            <p role="alert">
                              <strong>
                                {gt`Remove worker`} · {worker.hostName} ({worker.workerId})
                              </strong>{" "}
                              {gt`Access ends immediately across all projects. Its running jobs end at once without a result, and queued agent steps that only it could run are cancelled. A running worker deletes its temporary checkout and saved credential. If it is not running, its credential stays in ~/.anduril-workers on that machine until you run its saved restart command once or delete the file. The source repository stays on disk.`}
                            </p>
                            {removalNote}
                            <div className="flex flex-wrap gap-2">
                              <Button
                                autoFocus
                                size="compact"
                                variant="outline"
                                onClick={() => {
                                  const trigger = removeTrigger.current;
                                  flushSync(() => setConfirming(null));
                                  trigger?.focus();
                                }}
                              >{gt`Cancel`}</Button>
                              <Button
                                size="compact"
                                variant="destructive"
                                data-testid={`worker-confirm-revoke-${worker.workerId}`}
                                disabled={!onRevokeWorker || mutationsDisabled}
                                aria-label={gt`Remove worker` + " · " + identity}
                                onClick={() => void handleRevoke(worker)}
                              >{gt`Remove worker`}</Button>
                            </div>
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </fieldset>
          )}
        </div>
      ) : null}
    </section>
  );
}

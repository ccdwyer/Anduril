import {
  builderRepairCommand,
  LOCAL_COORDINATOR_WORKER_ID,
  FLEET_CHECK_IN_TIMEOUT_MS,
  FactoryFleetError,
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
  type WorkerAddress,
  type WorkerCapability,
  type WorkerDescriptor,
  type WorkerIsolationMode,
  type WorkerOs,
  type ProjectId,
} from "@t3tools/contracts";
import { APP_REPOSITORY_URL } from "@t3tools/contracts/appIdentity";
import { builderMismatchText } from "@t3tools/shared/factoryInbox";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useId, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Textarea } from "../../components/ui/textarea";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useNowSecond } from "../../hooks/useNowSecond";
import { randomUUID } from "../../lib/utils";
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
import { WorkerAddressSetup, type requestAddress } from "./WorkerAddressSetup";
import { focusManualCopy, WorkerCopy } from "./WorkerCopy";
import {
  isLocalCoordinator,
  localWorkerLauncher,
  workerCheckoutCommand,
  workerInstallCommand,
} from "./workerCommand";

const isFleetError = Schema.is(FactoryFleetError);

export interface WorkerAdminDrawerProps {
  readonly environmentId?: EnvironmentId;
  readonly snapshotAtMs?: number;
  readonly serverOffsetMs?: number;
  readonly expired?: boolean;
  readonly projectId?: ProjectId;
  readonly coordinatorUrl?: string | null;
  readonly workerPairCommand?: string | undefined;
  readonly onSetupAddress?: typeof requestAddress;
  readonly onCheckAddress?: () => Promise<WorkerAddress>;
  readonly localWorkerScript?: string | undefined;
  readonly coordinatorOs?: ExecutionEnvironmentPlatformOs | undefined;
  readonly builder?: FactoryFleetListWorkersResult["builder"];
  readonly projectTitle?: string | undefined;
  readonly onChooseBuilder?: (workerId: WorkerDescriptor["workerId"] | null) => Promise<boolean>;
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
  const nameOf = (worker: WorkerDescriptor) => {
    if (worker.workerId === LOCAL_COORDINATOR_WORKER_ID) return gt`This server`;
    if (
      props.builder &&
      props.workers.some(
        (other) => other.workerId !== worker.workerId && other.hostName === worker.hostName,
      )
    )
      return worker.hostName + " · " + new Date(worker.enrolledAtMs).toLocaleString();
    return worker.hostName;
  };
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
  const [onServer, setOnServer] = useState(false);
  const [connection, setConnection] = useState<WorkerAddress | null>(null);
  const address = connection && typeof connection !== "string" ? connection.origin : undefined;
  const guided = loopback && !!props.workerPairCommand && !!props.onCheckAddress;
  const browserSetup = guided && props.onSetupAddress && props.environmentId;
  const remote = guided && !onServer;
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
  const snapshot = (props.snapshotAtMs ?? 0) + (props.serverOffsetMs ?? 0);
  const connected = workers.filter(
    (worker) =>
      worker.workerId !== LOCAL_COORDINATOR_WORKER_ID &&
      worker.labels.dispatch === "distributed" &&
      worker.status === "active" &&
      props.projectId &&
      worker.allowedProjectIds?.includes(props.projectId) &&
      worker.lastCheckInAtMs !== null &&
      worker.lastCheckInAtMs <= snapshot &&
      snapshot - worker.lastCheckInAtMs <= FLEET_CHECK_IN_TIMEOUT_MS,
  );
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
        builder: boolean;
        command: string;
        runsOn: "this-server" | "refused-here" | "installer" | "checkout" | "powershell";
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

  const checkConnection = async () => {
    if (!props.onCheckAddress || mutationsDisabled) return;
    clearToken();
    setBusyKey("address");
    setError(null);
    setConnection(null);
    try {
      setConnection(await props.onCheckAddress());
    } catch {
      setConnection("unavailable");
    }
    setBusyKey(null);
  };
  const httpsAdvice = gt`Workers can be added only while this page is open at an https:// address or on the server's own computer, because the command carries a one-time secret. Open this page at the server's HTTPS address, for example its Tailscale Serve address, and add the worker there.`;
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
    target: {
      projectId: ProjectId;
      os: WorkerOs;
      distributed: boolean;
      listed: boolean;
      builderModel?: string | undefined;
    },
  ) => {
    const selected = remote && target.distributed ? address : undefined;
    const localSetup = loopback && !selected;
    const origin = selected ?? setupOrigin;
    const { enrollmentToken: code, setupExpiresAtMs, worker, credentialId } = enrolled;
    if (
      !origin ||
      (selected &&
        (enrolled.verifiedWorkerAddress !== selected ||
          URL.parse(selected)?.protocol !== "https:")) ||
      !setupExpiresAtMs ||
      setupExpiresAtMs <= Date.now() + (props.serverOffsetMs ?? 0) ||
      !/^fws1_[A-Za-z0-9_-]{43}$/.test(code) ||
      worker.allowedProjectIds?.length !== 1 ||
      worker.allowedProjectIds[0] !== target.projectId
    )
      throw new Error("Invalid worker setup receipt.");
    const payload = Base64Url.encode(
      JSON.stringify({
        origin,
        projectId: target.projectId,
        workerId: worker.workerId,
        code,
        ...(target.distributed && localSetup ? { repository: props.repository } : {}),
        ...(!target.distributed ? { agent: true } : {}),
      }),
    );
    const script = enrolled.localWorkerScript ?? "";
    const local = localSetup ? localWorkerLauncher(target.os, script) : undefined;
    // Earlier source servers advertised downloads only through their local launcher.
    const installer =
      target.os !== "windows" &&
      target.distributed &&
      !local &&
      (enrolled.workerInstallerAvailable ??
        (!loopback && !!localWorkerLauncher(target.os, script)));
    const here = localSetup && target.distributed && (!!local || installer);
    if (target.builderModel && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(target.builderModel))
      throw new Error("Invalid builder model");
    const command =
      (installer
        ? workerInstallCommand(origin, payload)
        : workerCheckoutCommand(
            target.os,
            local ?? "scripts/factory/distributed/worker.mjs",
            payload,
          )) +
      (here && onServer ? " --on-coordinator" : "") +
      (target.builderModel ? " --builder " + target.builderModel : "");
    setIssuedEnrollment({
      worker,
      credentialId,
      setupExpiresAtMs,
      listed: target.listed,
      builder: !!target.builderModel,
      command,
      runsOn:
        here && onServer
          ? "this-server"
          : here
            ? "refused-here"
            : local
              ? "this-server"
              : installer
                ? "installer"
                : target.os === "windows"
                  ? "powershell"
                  : "checkout",
      ...(local ? { localWorkerScript: script } : {}),
    });
    await copyCommand(command, credentialId);
  };

  const handleEnroll = async (
    trigger: HTMLElement,
    chosen?: WorkerCapability,
    builderModel?: string,
  ) => {
    if (!canManageFleet || !onEnrollWorker || mutationsDisabled) return;
    setFeedbackTarget(null);
    setNotice(null);
    const projectId = props.projectId;
    if (!projectId || !setupOrigin) {
      setError(httpsAdvice);
      return;
    }
    if (remote && distributed && !address) return;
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
        ...(remote && distributed && address ? { expectedWorkerAddress: address } : {}),
        ...(os !== "windows" ? { useCoordinatorCheckout: true } : {}),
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
        if (!trigger.isConnected) {
          setBusyKey(null);
          return;
        }
        await showSetupCommand(enrolled, {
          projectId,
          os,
          distributed,
          listed: false,
          builderModel,
        });
        if (chosen) setCapabilitiesRaw(capabilities.join(", "));
      }
      setHostName("");
    } catch (cause) {
      if (remote && distributed && isFleetError(cause) && cause.workerAddressProblem) {
        setConnection(cause.workerAddressProblem);
      } else {
        if (remote && distributed) setConnection(null);
        setError(
          gt`Enrollment was not confirmed. Refresh the fleet and remove any incomplete enrollment for this worker before retrying.`,
        );
      }
    }
    setBusyKey(null);
  };

  const notReissued = gt`No new command was issued. Refresh the fleet. If the worker already used its setup command, remove it and add it again.`;
  const handleReissueSetup = async (worker: WorkerDescriptor, builderModel?: string) => {
    if (!canManageFleet || !onReissueSetup || mutationsDisabled) return;
    setFeedbackTarget(worker);
    setNotice(null);
    const projectId = worker.allowedProjectIds?.length === 1 ? worker.allowedProjectIds[0] : null;
    if (!projectId || !setupOrigin) {
      setError(httpsAdvice);
      return;
    }
    setError(null);
    clearToken();
    const needsAddress = remote && worker.labels.dispatch === "distributed";
    if (needsAddress && !address) return;
    setBusyKey(`reissue:${worker.workerId}`);
    try {
      const reissued = await onReissueSetup({
        ...(needsAddress && address ? { expectedWorkerAddress: address } : {}),
        workerId: worker.workerId,
        ...(worker.os !== "windows" ? { useCoordinatorCheckout: true } : {}),
      });
      if (reissued.worker.workerId === worker.workerId)
        await showSetupCommand(reissued, {
          projectId,
          os: worker.os,
          distributed: worker.labels.dispatch === "distributed",
          listed: true,
          builderModel,
        });
      else setError(notReissued);
    } catch (cause) {
      if (needsAddress && isFleetError(cause) && cause.workerAddressProblem) {
        setConnection(cause.workerAddressProblem);
      } else {
        if (needsAddress) setConnection(null);
        setError(notReissued);
      }
    }
    setBusyKey(null);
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
    }
    setBusyKey(null);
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
    }
    setBusyKey(null);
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
    }
    setBusyKey(null);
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
  const builder = props.onChooseBuilder && props.projectId ? props.builder : undefined;
  const chooseBuilder = async (id: WorkerDescriptor["workerId"] | null) => {
    if (!props.onChooseBuilder || mutationsDisabled || !builder || builder.fixed) return;
    setBusyKey("builder");
    setFeedbackTarget(null);
    setNotice(null);
    setError(null);
    const confirmed = await props.onChooseBuilder(id).catch(() => false);
    setBusyKey(null);
    if (!confirmed)
      setError(gt`Could not confirm the build computer. Refresh Workers and check the choice.`);
  };
  const addCheckFirst =
    !!props.onRouteCheck && setup && "reason" in setup && setup.reason === "no_routes";
  const enrollButton = (
    <Button
      size="sm-multiline"
      variant={needsManifest ? "outline" : "default"}
      type="button"
      data-testid="enroll-submit-button"
      disabled={!onEnrollWorker || mutationsDisabled || (remote && distributed && !address)}
      onClick={(event) => void handleEnroll(event.currentTarget)}
    >
      {busyKey === "enroll"
        ? gt`Enrolling…`
        : needsManifest
          ? gt`Add preconfigured worker and copy command`
          : distributed
            ? gt`Copy checks-only command`
            : gt`Copy setup command`}
    </Button>
  );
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
              {builder && (
                <BuilderPicker
                  builder={builder}
                  project={props.projectTitle}
                  nameOf={nameOf}
                  workers={workers}
                  disabled={mutationsDisabled}
                  choose={chooseBuilder}
                  addressReady={!!setupOrigin && (!loopback || !!address || onServer)}
                  canEnroll={distributed && os !== "windows" && !!onEnrollWorker}
                  enroll={(trigger) => handleEnroll(trigger, undefined, builder.setupModel)}
                  reissue={
                    onReissueSetup
                      ? (worker) => handleReissueSetup(worker, builder.setupModel)
                      : undefined
                  }
                />
              )}
              <div
                data-testid="worker-admin-enroll-form"
                className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5"
              >
                {!builder && props.onChooseBuilder && props.projectId && (
                  <p className="text-muted-foreground">
                    {gt`Ready workers can run assigned checks. Builds run on the server unless an administrator sets up a specific worker for this project.`}{" "}
                    {APP_REPOSITORY_URL ? (
                      <a
                        className="text-info underline"
                        target="_blank"
                        rel="noreferrer"
                        href={`${APP_REPOSITORY_URL}/blob/main/docs/factory/distributed-checks.md#optional-codex-builders`}
                      >{gt`Set up a builder`}</a>
                    ) : null}
                  </p>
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
                          {gt`Dedicated to builds or checks`}
                        </label>
                        {distributed && (
                          <p className="text-2xs text-muted-foreground">{gt`The command you copy determines which. Add a separate worker for regular fleet work.`}</p>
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
                    {addCheckFirst && enrollButton}
                  </div>
                </details>

                {distributed && Number(headlessSlots) > 1 && (
                  <p className="text-warning-foreground">{gt`The copied command runs one check at a time. Use one headless slot and add another worker for parallel checks.`}</p>
                )}
                {props.projectId && !distributed && (
                  <p className="text-muted-foreground">{gt`The setup command only saves credentials. Start your interactive agent with the private settings file shown in the terminal.`}</p>
                )}
                {guided && distributed ? (
                  !onServer &&
                  (browserSetup ? (
                    <WorkerAddressSetup
                      request={props.onSetupAddress!}
                      check={props.onCheckAddress!}
                      linux={localOs === "linux"}
                      environmentId={browserSetup}
                      connection={connection}
                      setConnection={setConnection}
                      disabled={mutationsDisabled}
                      clearToken={clearToken}
                    />
                  ) : (
                    <div className="space-y-2 rounded-md border border-border bg-background p-3">
                      <h4 className="font-medium">{gt`Set up another computer`}</h4>
                      <p>{gt`Connect both computers to the same Tailscale network. Run this command in a terminal on this computer to give the server a private address that stays on after restarts.`}</p>
                      <div>
                        <WorkerCopy text={props.workerPairCommand!} />
                      </div>
                      <p className="text-muted-foreground">{gt`Keep the sign-in link private. It’s for a phone or browser. Stay in this tab to set up the worker.`}</p>
                      <details className="text-muted-foreground">
                        <summary className="cursor-pointer">{gt`How to remove the address`}</summary>
                        {address ? (
                          <code className="select-all break-all">
                            {`tailscale serve --https=${new URL(address).port || "443"} --set-path=/ off`}
                          </code>
                        ) : (
                          gt`When the command creates an address, it also prints the command to remove it.`
                        )}
                      </details>
                      <Button
                        type="button"
                        size="sm-multiline"
                        variant={address ? "outline" : "default"}
                        disabled={mutationsDisabled}
                        onClick={() => void checkConnection()}
                      >
                        {busyKey === "address" ? gt`Checking…` : gt`Check connection`}
                      </Button>
                      {connection && (
                        <p role="status" className="break-words">
                          {typeof connection !== "string" ? (
                            <code>{connection.origin}</code>
                          ) : connection === "policy" ? (
                            gt`Your organization blocks remote access. Ask your administrator for help.`
                          ) : connection === "disabled" ? (
                            gt`Ask your Tailscale administrator to enable MagicDNS and HTTPS certificates.`
                          ) : connection === "starting" ? (
                            gt`The address isn’t answering yet. Wait a minute and check again.`
                          ) : connection === "different" ? (
                            gt`This address doesn’t match this server. Ask the server owner to check the address in Tailscale.`
                          ) : connection === "missing" ? (
                            gt`No address yet. Run the command above, then check again.`
                          ) : (
                            gt`Tailscale isn’t ready. Install it and sign in on this computer.`
                          )}
                        </p>
                      )}
                    </div>
                  ))
                ) : loopback ? (
                  <p className="text-muted-foreground">
                    {gt`This command only works on the coordinator machine. To add another machine, open Factory over HTTPS.`}
                  </p>
                ) : url && !setupOrigin ? (
                  <p data-testid="worker-https-advice" className="text-muted-foreground">
                    {httpsAdvice}
                  </p>
                ) : null}
                {loopback && distributed ? (
                  <div className="space-y-1">
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        data-testid="enroll-on-server-checkbox"
                        checked={onServer}
                        onChange={(event) => {
                          clearToken();
                          setConnection(null);
                          setOnServer(event.target.checked);
                        }}
                      />
                      {gt`Run this worker on the server's own computer`}
                    </label>
                    <p className="text-2xs text-muted-foreground">{gt`A worker runs project code from every revision it checks, so here it could read this server's files and secrets. Use a separate computer when you can.`}</p>
                  </div>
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
                          ? gt`Add a check to run after each build.`
                          : gt`No remote check is set up for this project. The server owner sets one up in Connections → Workers.`}{" "}
                    {!addCheckFirst &&
                      gt`Until then, the copied command stops without using its setup code, unless this worker has its own approved manifest.`}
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
                {!needsManifest && enrollButton}
                {props.onRouteCheck &&
                props.environmentId &&
                props.projectId &&
                setup &&
                (!("reason" in setup) || setup.reason === "no_routes") ? (
                  <RouteCheck
                    connected={props.expired || !props.snapshotAtMs ? undefined : connected}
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
                          disabled={
                            !onEnrollWorker ||
                            mutationsDisabled ||
                            (remote && distributed && !address)
                          }
                          onClick={(event) => void handleEnroll(event.currentTarget, tag)}
                        >
                          <span>
                            {gt`Copy checks-only command`} · <code>{tag}</code>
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
                {needsManifest && !addCheckFirst && enrollButton}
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
                      {issuedEnrollment.builder
                        ? gt`Paste the command in a terminal on the other computer. Sign in to Codex there, then choose the computer above.`
                        : issuedEnrollment.runsOn === "installer"
                          ? gt`Paste this command into a terminal on the worker computer. It sets up the worker and keeps it running in the background, also after a restart.`
                          : issuedEnrollment.runsOn === "this-server"
                            ? gt`This page is open on the server's own computer, so this command runs the worker here, next to the server. To add a separate computer, open this page at the server's network address and add the worker there.`
                            : issuedEnrollment.runsOn === "refused-here"
                              ? gt`This page is open on the server's own computer, so this command only works here, and it stops before running a worker next to the server. To add a separate computer, open this page at the server's network address. To run the worker here anyway, tick Run this worker on the server's own computer and add it again.`
                              : issuedEnrollment.runsOn === "powershell"
                                ? gt`Windows needs a separate download. Get the Anduril source code on the worker, open its folder in PowerShell and run this command.`
                                : gt`Download the Anduril source code on the worker, open its folder in a terminal and run this command.`}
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
                    ) : issuedEnrollment.builder ? null : (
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
                    const identity = builder
                      ? nameOf(worker)
                      : nameOf(worker) + " · " + worker.workerId;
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
                              collapseRecovery={!!builder}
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
                          {!builder && worker.labels.dispatch && (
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
                              disabled={
                                mutationsDisabled ||
                                (remote && worker.labels.dispatch === "distributed" && !address)
                              }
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
                                {gt`Remove worker`} ·{" "}
                                {builder
                                  ? nameOf(worker)
                                  : worker.hostName + " (" + worker.workerId + ")"}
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

function BuilderPicker({
  nameOf,
  builder,
  project,
  workers,
  disabled,
  choose,
  addressReady,
  canEnroll,
  enroll,
  reissue,
}: {
  nameOf: (worker: WorkerDescriptor) => string;
  builder: NonNullable<WorkerAdminDrawerProps["builder"]>;
  project: string | undefined;
  workers: readonly WorkerDescriptor[];
  disabled: boolean;
  choose: (id: WorkerDescriptor["workerId"] | null) => Promise<void>;
  addressReady: boolean;
  canEnroll: boolean;
  enroll: (trigger: HTMLElement) => Promise<void>;
  reissue: ((worker: WorkerDescriptor) => Promise<void>) | undefined;
}) {
  const gt = useGT();
  const { selected, choices, setupModel, fixed } = builder;
  const current = choices.find((c) => c.workerId === selected?.workerId);
  const waiting = selected && (current?.status !== "ready" || selected.needsConfirmation);
  const [asked, setAsked] = useState<WorkerDescriptor["workerId"] | null>(null);
  const ready = choices.flatMap((c) => {
    const worker = workers.find((w) => w.workerId === c.workerId);
    return worker && c.status === "ready" ? [worker] : [];
  });
  const settled = (worker: WorkerDescriptor) =>
    worker.workerId === selected?.workerId && !selected.needsConfirmation;
  const offers = ready.filter((worker) => !settled(worker));
  // Every way to send builds to a computer goes through one offer that says what it means.
  const offered =
    offers.find((w) => w.workerId === asked) ??
    offers.find((w) => !selected || w.workerId === selected.workerId);
  const reason = (status: (typeof choices)[number]["status"]) => {
    switch (status) {
      case "ready":
        return null;
      case "offline":
        return gt`Wake this computer and reconnect the worker.`;
      case "login":
        return gt`Sign in to Codex on this computer.`;
      case "setup":
        return gt`This computer only runs checks. Add it as a builder too.`;
      case "reviewer":
        return gt`Keep reviews separate. Add a different worker for builds.`;
      case "membership":
        return gt`This project uses personal accounts. Build on this server.`;
      case "project":
        return gt`Add a dedicated macOS or Linux worker for this project.`;
      case "paused":
        return gt`Resume this worker below.`;
      case "trust":
        return gt`Confirm the project repository on the Board.`;
      case "model":
        return gt`Under Board → Project setup → Default model, choose this builder’s Codex model with default effort.`;
    }
  };
  const setup =
    setupModel || choices.length === 0 ? (
      <details className="space-y-2" open={!!setupModel && choices.length === 0 && !selected}>
        <summary className="cursor-pointer text-info">{gt`Set up a builder`}</summary>
        <p>{gt`The computer receives the project files. You sign in to Codex once on that computer.`}</p>
        {!setupModel ? (
          <p>{gt`On the Board, confirm the repository. Then choose a Codex model with default effort under Board → Project setup → Default model.`}</p>
        ) : !addressReady ? (
          <p>{gt`Connect the other computer below first.`}</p>
        ) : !canEnroll ? (
          <p>{reason("project")}</p>
        ) : (
          <Button
            type="button"
            size="sm-multiline"
            variant="outline"
            disabled={disabled}
            onClick={(event) => void enroll(event.currentTarget)}
          >{gt`Add builder and copy command`}</Button>
        )}
      </details>
    ) : (
      !choices.some(
        (c) => c.status === "membership" || c.status === "trust" || c.status === "model",
      ) && (
        <p>{gt`On the Board, confirm the repository. Then choose a Codex model with default effort under Board → Project setup → Default model.`}</p>
      )
    );
  if (!fixed && !selected && choices.length === 0) return setup;
  return (
    <section
      aria-label={gt`Where should builds run?`}
      className="space-y-2 rounded-md border border-border p-3 text-xs"
    >
      <h4 className="font-medium text-foreground">{gt`Where should builds run?`}</h4>
      {fixed ? (
        <p>
          {gt`The server administrator has fixed where builds run.`}
          {selected && <> · {selected.name}</>}
        </p>
      ) : (
        <>
          <p className="text-muted-foreground">{gt`Changing this stops builds that no computer has picked up yet. Nothing is charged, and a project owner can start them again. Builds already picked up stay where they are.`}</p>
          {waiting && (
            <p role="status" className="text-warning-foreground">
              {!current
                ? gt`${{ computer: selected.name }} was removed. Choose a computer to resume builds.`
                : selected.needsConfirmation
                  ? gt`The setup on ${{ computer: selected.name }} changed. Confirm it to resume builds.`
                  : gt`Builds are waiting for ${{ computer: selected.name }}.`}
            </p>
          )}
          {offered && (
            <BuilderOffer
              computer={nameOf(offered)}
              project={project}
              model={setupModel}
              confirm={offered.workerId === selected?.workerId}
              disabled={disabled}
              choose={() => void choose(offered.workerId)}
            />
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm-multiline"
              variant={!selected ? "default" : "outline"}
              aria-pressed={!selected}
              disabled={disabled || !selected}
              onClick={() => void choose(null)}
            >
              {!selected && <span aria-hidden="true">✓ </span>}
              {waiting ? gt`Build on this server instead` : gt`This server`}
            </Button>
            {ready.map((worker) => {
              const { workerId } = worker;
              const active = settled(worker);
              const open = worker === offered;
              // An offer shown without asking needs no button of its own.
              if (open && workerId !== asked) return null;
              return (
                <Button
                  key={workerId}
                  type="button"
                  size="sm-multiline"
                  variant={active ? "default" : "outline"}
                  {...(active ? { "aria-pressed": true } : { "aria-expanded": open })}
                  disabled={disabled || active}
                  onClick={() => setAsked(open ? null : workerId)}
                >
                  {active && <span aria-hidden="true">✓ </span>}
                  {nameOf(worker)}
                </Button>
              );
            })}
          </div>
          {choices.map((choice) => {
            const { workerId, status, repairProfile, updated, requiredModel, builderModel } =
              choice;
            const worker = workers.find((w) => w.workerId === workerId);
            if (!worker || status === "ready") return null;
            const command = repairProfile && builderRepairCommand(repairProfile);
            const computer = nameOf(worker);
            const unused = worker.setup && !worker.setup.used && worker.lastCheckInAtMs === null;
            return (
              <div key={workerId} className="space-y-1 border-t border-border pt-2">
                <p>
                  <strong>{nameOf(worker)}</strong> · {gt`Can’t build yet`}
                </p>
                <p className="break-words text-muted-foreground">
                  {command
                    ? status === "login"
                      ? gt`${{ computer }} is signed out.`
                      : updated
                        ? gt`Codex on ${{ computer }} was updated.`
                        : gt`Codex on ${{ computer }} needs setup.`
                    : unused && status === "setup"
                      ? gt`Setup hasn’t finished yet.`
                      : status === "model" && requiredModel && builderModel
                        ? builderMismatchText(computer, requiredModel, builderModel, gt)
                        : reason(status)}
                </p>
                {command && (
                  <>
                    <p>{gt`Paste this command in a terminal on ${{ computer }}.`}</p>
                    <WorkerCopy
                      text={command}
                      subject={computer}
                      commandLabel={gt`Copy repair command`}
                    />
                  </>
                )}
                {unused && status === "setup" && setupModel && reissue && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm-multiline"
                    disabled={disabled || !addressReady}
                    onClick={() => void reissue(worker)}
                  >{gt`Replace unused command with builder setup`}</Button>
                )}
              </div>
            );
          })}
          {setup}
        </>
      )}
    </section>
  );
}

/** Choosing a builder sends the project's files to that computer, so the choice names what it means. */
function BuilderOffer({
  computer,
  project,
  model,
  confirm,
  disabled,
  choose,
}: {
  computer: string;
  project: string | undefined;
  model: string | undefined;
  confirm: boolean;
  disabled: boolean;
  choose: () => void;
}) {
  const gt = useGT();
  const name = project ?? gt`this project`;
  return (
    <div role="status" className="space-y-2 rounded-md border border-info/40 bg-info/5 p-2">
      <p className="font-medium text-foreground">{gt`${{ computer }} is ready. Build ${{ project: name }} there?`}</p>
      <p className="text-muted-foreground">
        {model
          ? gt`Each build sends the files of ${{ project: name }} from this server to ${{ computer }} and uses ${{ model }} with the Codex sign-in on ${{ computer }}, which pays for it.`
          : gt`Each build sends the files of ${{ project: name }} from this server to ${{ computer }} and uses the Codex sign-in on ${{ computer }}, which pays for it.`}
      </p>
      <Button type="button" size="sm-multiline" disabled={disabled} onClick={choose}>
        {confirm ? gt`Confirm ${{ computer }}` : gt`Build on ${{ computer }}`}
      </Button>
    </div>
  );
}

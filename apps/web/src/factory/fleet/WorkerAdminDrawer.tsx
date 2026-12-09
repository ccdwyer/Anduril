import {
  NonNegativeInt,
  TrimmedNonEmptyString,
  type FactoryFleetDrainWorkerInput,
  type FactoryFleetEnrollWorkerInput,
  type FactoryFleetEnrollWorkerResult,
  type FactoryFleetRevokeWorkerInput,
  type FactoryFleetUpdateLabelsInput,
  type WorkerCapability,
  type WorkerDescriptor,
  type WorkerIsolationMode,
  type WorkerOs,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

export interface WorkerAdminDrawerProps {
  readonly workers: ReadonlyArray<WorkerDescriptor>;
  /** Operator-only gate derived from server-side `ProjectPrincipal`. */
  readonly canManageFleet: boolean;
  readonly defaultOpen?: boolean;
  readonly onEnrollWorker?: (
    input: FactoryFleetEnrollWorkerInput,
  ) => void | FactoryFleetEnrollWorkerResult | Promise<void | FactoryFleetEnrollWorkerResult>;
  readonly onUpdateLabels?: (input: FactoryFleetUpdateLabelsInput) => void | Promise<void>;
  readonly onDrainWorker?: (input: FactoryFleetDrainWorkerInput) => void | Promise<void>;
  readonly onRevokeWorker?: (input: FactoryFleetRevokeWorkerInput) => void | Promise<void>;
}

const DEFAULT_MAC_CAPABILITIES =
  "os.macos, browser.chromium, ios.simulator, node.build, xcode.build, capture.window";
const DEFAULT_LINUX_CAPABILITIES = "os.linux, browser.chromium, node.build";
const DEFAULT_WINDOWS_CAPABILITIES = "os.windows, browser.chromium, node.build";

function parseLabels(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (key.length > 0 && value.length > 0) {
      result[key] = TrimmedNonEmptyString.make(value);
    }
  }
  return result;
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
export function WorkerAdminDrawer(props: WorkerAdminDrawerProps) {
  const gt = useGT();
  const {
    workers,
    canManageFleet,
    defaultOpen = false,
    onEnrollWorker,
    onUpdateLabels,
    onDrainWorker,
    onRevokeWorker,
  } = props;

  const [open, setOpen] = useState(defaultOpen);
  const [hostName, setHostName] = useState("");
  const [os, setOs] = useState<WorkerOs>("macos");
  const [capabilitiesRaw, setCapabilitiesRaw] = useState(DEFAULT_MAC_CAPABILITIES);
  const [interactiveSlots, setInteractiveSlots] = useState("1");
  const [headlessSlots, setHeadlessSlots] = useState("2");
  const [isolationMode, setIsolationMode] = useState<WorkerIsolationMode>(
    "os_user_and_exclusive_slot",
  );
  const [labelsByWorker, setLabelsByWorker] = useState<Readonly<Record<string, string>>>({});
  const [reasonByWorker, setReasonByWorker] = useState<Readonly<Record<string, string>>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [issuedEnrollment, setIssuedEnrollment] = useState<FactoryFleetEnrollWorkerResult | null>(
    null,
  );
  const [copiedToken, setCopiedToken] = useState(false);

  const handleOsChange = (nextOs: WorkerOs) => {
    setOs(nextOs);
    setCapabilitiesRaw(
      nextOs === "linux"
        ? DEFAULT_LINUX_CAPABILITIES
        : nextOs === "windows"
          ? DEFAULT_WINDOWS_CAPABILITIES
          : DEFAULT_MAC_CAPABILITIES,
    );
  };

  const handleEnroll = async () => {
    if (!canManageFleet || !onEnrollWorker) return;
    const trimmedHost = hostName.trim();
    if (trimmedHost.length === 0) {
      setErrorMessage(gt`Host name is required.`);
      return;
    }
    const capabilities = parseCapabilities(capabilitiesRaw);
    if (
      os === "linux" &&
      capabilities.some((cap) => cap === "ios.simulator" || cap === "xcode.build")
    ) {
      setErrorMessage(
        gt`Linux workers are web-only and cannot advertise ios.simulator or xcode.build.`,
      );
      return;
    }
    setErrorMessage(null);
    setCopiedToken(false);
    setBusyKey("enroll");
    try {
      const enrolled = await onEnrollWorker({
        hostName: TrimmedNonEmptyString.make(trimmedHost),
        os,
        capabilities,
        interactiveSlotsTotal: NonNegativeInt.make(Math.max(0, Number(interactiveSlots) || 0)),
        headlessSlotsTotal: NonNegativeInt.make(Math.max(0, Number(headlessSlots) || 0)),
        isolationMode,
      });
      if (enrolled !== undefined && enrolled.enrollmentToken) {
        setIssuedEnrollment(enrolled);
      }
      setHostName("");
    } finally {
      setBusyKey(null);
    }
  };

  const handleCopyEnrollmentToken = async () => {
    if (issuedEnrollment === null) return;
    try {
      await navigator.clipboard?.writeText(issuedEnrollment.enrollmentToken);
      setCopiedToken(true);
    } catch {
      setCopiedToken(false);
    }
  };

  const handleUpdateLabels = async (worker: WorkerDescriptor) => {
    if (!canManageFleet || !onUpdateLabels) return;
    const raw =
      labelsByWorker[worker.workerId] ??
      Object.entries(worker.labels)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ");
    setBusyKey(`labels:${worker.workerId}`);
    try {
      await onUpdateLabels({
        workerId: worker.workerId,
        labels: parseLabels(raw),
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleDrain = async (worker: WorkerDescriptor) => {
    if (!canManageFleet || !onDrainWorker) return;
    const reason = (reasonByWorker[worker.workerId] ?? "").trim();
    setBusyKey(`drain:${worker.workerId}`);
    try {
      await onDrainWorker({
        workerId: worker.workerId,
        ...(reason.length > 0 ? { reason } : {}),
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleRevoke = async (worker: WorkerDescriptor) => {
    if (!canManageFleet || !onRevokeWorker) return;
    const reason = (reasonByWorker[worker.workerId] ?? "").trim();
    if (reason.length === 0) {
      setErrorMessage(gt`Enter a revocation reason before revoking a worker.`);
      return;
    }
    setErrorMessage(null);
    setBusyKey(`revoke:${worker.workerId}`);
    try {
      await onRevokeWorker({
        workerId: worker.workerId,
        reason: TrimmedNonEmptyString.make(reason),
      });
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <section
      aria-label={gt`Worker administration`}
      data-testid="worker-admin-drawer"
      className="rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          data-testid="worker-admin-toggle"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
          className="flex items-center gap-2 text-left font-semibold text-foreground"
        >
          <span>{gt`Worker administration`}</span>
          <span className="rounded bg-muted px-1.5 py-0.5 text-3xs font-normal text-muted-foreground">
            {canManageFleet ? gt`Operator` : gt`Read-only`}
          </span>
        </button>
        <span className="text-2xs text-muted-foreground">{open ? gt`Hide` : gt`Show`}</span>
      </div>

      {open ? (
        <div className="mt-3 space-y-3">
          <div
            data-testid="worker-revocation-honest-note"
            className="rounded-md border border-warning/40 bg-warning-surface px-2.5 py-2 text-2xs text-warning-foreground"
          >
            <strong>{gt`Honest revocation guarantee:`}</strong>{" "}
            {gt`Revoking a worker immediately denies future check-ins, leases, credential minting, and artifact reads, and requests a workspace wipe when reachable. Bytes already downloaded to that machine prior to revocation cannot be cryptographically recalled; rotate exposed project secrets separately.`}
          </div>

          {!canManageFleet ? (
            <p
              data-testid="worker-admin-operator-only-notice"
              className="rounded-md border border-border bg-muted/40 px-2.5 py-2 text-2xs text-muted-foreground"
            >
              {gt`Fleet enrollment, labels, drain, and revoke controls are restricted to operators and project owners.`}
            </p>
          ) : (
            <>
              {errorMessage !== null ? (
                <p
                  data-testid="worker-admin-error"
                  className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-2xs text-destructive"
                >
                  {errorMessage}
                </p>
              ) : null}

              <div
                data-testid="worker-admin-enroll-form"
                className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5"
              >
                <div className="font-semibold text-foreground">{gt`Enroll worker`}</div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <label className="space-y-1">
                    <span className="block text-2xs text-muted-foreground">{gt`Host name`}</span>
                    <input
                      type="text"
                      data-testid="enroll-hostname-input"
                      value={hostName}
                      onChange={(event) => setHostName(event.target.value)}
                      placeholder={gt`mac-runner-02`}
                      className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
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
                    <input
                      type="number"
                      min={0}
                      data-testid="enroll-interactive-slots-input"
                      value={interactiveSlots}
                      onChange={(event) => setInteractiveSlots(event.target.value)}
                      className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="block text-2xs text-muted-foreground">
                      {gt`Headless slots`}
                    </span>
                    <input
                      type="number"
                      min={0}
                      data-testid="enroll-headless-slots-input"
                      value={headlessSlots}
                      onChange={(event) => setHeadlessSlots(event.target.value)}
                      className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
                    />
                  </label>
                </div>

                <label className="block space-y-1">
                  <span className="block text-2xs text-muted-foreground">
                    {gt`Capabilities (comma-separated)`}
                  </span>
                  <input
                    type="text"
                    data-testid="enroll-capabilities-input"
                    value={capabilitiesRaw}
                    onChange={(event) => setCapabilitiesRaw(event.target.value)}
                    className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-2xs text-foreground"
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

                <button
                  type="button"
                  data-testid="enroll-submit-button"
                  disabled={busyKey !== null}
                  onClick={() => void handleEnroll()}
                  className="rounded border border-primary/40 bg-primary/10 px-2.5 py-1 font-medium text-primary hover:bg-primary/20 disabled:opacity-50"
                >
                  {busyKey === "enroll" ? gt`Enrolling…` : gt`Enroll worker`}
                </button>

                {issuedEnrollment !== null ? (
                  <div
                    data-testid="enroll-token-banner"
                    className="space-y-1.5 rounded-md border border-primary/40 bg-primary/5 p-2 text-2xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <strong className="text-foreground">
                        {gt`One-time enrollment token for`}{" "}
                        <span className="font-mono">{issuedEnrollment.worker.workerId}</span>
                      </strong>
                      <button
                        type="button"
                        data-testid="enroll-token-dismiss-button"
                        onClick={() => {
                          setIssuedEnrollment(null);
                          setCopiedToken(false);
                        }}
                        className="text-muted-foreground hover:text-foreground"
                      >
                        {gt`Dismiss`}
                      </button>
                    </div>
                    <p className="text-muted-foreground">
                      {gt`Copy this token now. Only its SHA-256 digest is stored on the server and it will not be shown again.`}
                    </p>
                    <div className="flex items-center gap-1.5">
                      <code
                        data-testid="enroll-token-value"
                        className="flex-1 overflow-x-auto rounded border border-border bg-background px-2 py-1 font-mono text-2xs text-foreground"
                      >
                        {issuedEnrollment.enrollmentToken}
                      </code>
                      <button
                        type="button"
                        data-testid="enroll-token-copy-button"
                        onClick={() => void handleCopyEnrollmentToken()}
                        className="rounded border border-border bg-background px-2 py-1 font-medium text-foreground hover:bg-muted"
                      >
                        {copiedToken ? gt`Copied` : gt`Copy token`}
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>

              {workers.length > 0 ? (
                <ul className="space-y-2" data-testid="worker-admin-controls-list">
                  {workers.map((worker) => {
                    const defaultLabels = Object.entries(worker.labels)
                      .map(([k, v]) => `${k}=${v}`)
                      .join(", ");
                    const labelsValue = labelsByWorker[worker.workerId] ?? defaultLabels;
                    const reasonValue = reasonByWorker[worker.workerId] ?? "";
                    const isRevoked = worker.status === "revoked";

                    return (
                      <li
                        key={worker.workerId}
                        data-testid={`worker-admin-row-${worker.workerId}`}
                        className="space-y-2 rounded-md border border-border bg-muted/15 p-2"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-semibold text-foreground">
                            {worker.workerId}
                          </span>
                          <span className="font-mono text-2xs text-muted-foreground">
                            {worker.status}
                          </span>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          <input
                            type="text"
                            data-testid={`worker-labels-input-${worker.workerId}`}
                            value={labelsValue}
                            disabled={isRevoked}
                            onChange={(event) =>
                              setLabelsByWorker((prev) => ({
                                ...prev,
                                [worker.workerId]: event.target.value,
                              }))
                            }
                            placeholder={gt`pool=primary, region=us-east`}
                            className="min-w-40 flex-1 rounded border border-border bg-background px-2 py-1 font-mono text-2xs text-foreground"
                          />
                          <button
                            type="button"
                            data-testid={`worker-labels-save-${worker.workerId}`}
                            disabled={isRevoked || busyKey !== null}
                            onClick={() => void handleUpdateLabels(worker)}
                            className="rounded border border-border bg-background px-2 py-1 text-2xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
                          >
                            {gt`Save labels`}
                          </button>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          <input
                            type="text"
                            data-testid={`worker-reason-input-${worker.workerId}`}
                            value={reasonValue}
                            disabled={isRevoked}
                            onChange={(event) =>
                              setReasonByWorker((prev) => ({
                                ...prev,
                                [worker.workerId]: event.target.value,
                              }))
                            }
                            placeholder={gt`Drain or revoke reason`}
                            className="min-w-40 flex-1 rounded border border-border bg-background px-2 py-1 text-2xs text-foreground"
                          />
                          <button
                            type="button"
                            data-testid={`worker-drain-button-${worker.workerId}`}
                            disabled={isRevoked || worker.status === "draining" || busyKey !== null}
                            onClick={() => void handleDrain(worker)}
                            className="rounded border border-warning/40 bg-warning-surface px-2 py-1 text-2xs font-medium text-warning-foreground disabled:opacity-50"
                          >
                            {gt`Drain`}
                          </button>
                          <button
                            type="button"
                            data-testid={`worker-revoke-button-${worker.workerId}`}
                            disabled={isRevoked || busyKey !== null}
                            onClick={() => void handleRevoke(worker)}
                            className="rounded border border-destructive/40 bg-destructive/12 px-2 py-1 text-2xs font-medium text-destructive disabled:opacity-50"
                          >
                            {gt`Revoke`}
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}

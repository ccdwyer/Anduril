import type {
  FactoryEventKind,
  FactoryEventPayload,
  FactoryWaitClass,
  OrchestrationV2StoredEvent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { FACTORY_WAIT_THRESHOLDS } from "@t3tools/shared/factoryActivity";
import * as DateTime from "effect/DateTime";

/**
 * B1-2: upstream orchestration events → factory operations. Pure, so fixtures can check that
 * every event lands on the right step and attempt. Content never crosses: labels are short
 * sanitized summaries, and an unmapped event keeps only its type and size.
 */

export type FactoryMapOp =
  | {
      readonly op: "place_thread";
      readonly threadId: string;
      /** The thread whose request this one joins: itself, or a subagent's root. */
      readonly requestThreadId: string;
      /** A workflow step joins its workflow run's request instead. */
      readonly workflowRunId: string | null;
      readonly parentThreadId: string | null;
      readonly label: string;
      readonly projectId?: string;
    }
  | {
      readonly op: "attempt";
      readonly threadId: string;
      readonly attemptId: string;
      readonly runId: string;
      /** A queued attempt waits behind the running turn; only a running one takes the lease. */
      readonly phase: "queued" | "running" | "ended";
    }
  | { readonly op: "session_attached"; readonly threadId: string; readonly sessionId: string }
  | {
      readonly op: "turn";
      readonly threadId: string;
      readonly attemptId: string;
      readonly nativeTurnRef: string;
      readonly phase: "started" | "ended";
      readonly label: string;
      readonly observedAt: number;
    }
  | {
      readonly op: "event";
      readonly threadId: string;
      /** The upstream provider turn the event belongs to, when it names one. */
      readonly nativeTurnRef: string | null;
      /** Status-transition key: the event is emitted only when this item's status changes. */
      readonly itemKey: { readonly itemId: string; readonly status: string } | null;
      readonly kind: FactoryEventKind;
      readonly label: string;
      readonly payload: FactoryEventPayload;
      readonly observedAt: number;
      /**
       * A command wait's trimmed text, which the ingestor turns into the request-keyed command key
       * (Fable 15:55). It never reaches an event.
       */
      readonly command?: string;
    };

const MAX_LABEL = 160;

/** Upstream events that carry no work progress: thread metadata, UI state, mirrors of items. */
const NOT_ACTIVITY = new Set<string>([
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
  "thread.settled",
  "thread.unsettled",
  "thread.snoozed",
  "thread.unsnoozed",
  "thread.pinned",
  "thread.auto-settle-set",
  "thread.unpinned",
  "thread.pin-reordered",
  "thread.active-reordered",
  "thread.tags-updated",
  "thread.tool-overrides-updated",
  "thread.visited",
  "thread.marked-unread",
  "thread.pull-request-synced",
  "thread.issue-synced",
  "thread.runtime-mode-updated",
  "thread.interaction-mode-updated",
  "thread.model-selection-updated",
  "thread.provider-switched",
  "thread.guest-share-updated",
  "thread.pull-request-link-updated",
  "thread.visit-recorded",
  "run.created",
  "run.updated",
  "run.background-work-cancelled",
  "run.output-submitted",
  "node.updated",
  "subagent.updated",
  "provider-session.updated",
  "provider-session.detached",
  "provider-thread.updated",
  "message.updated",
  "plan.updated",
  "checkpoint-scope.created",
  "checkpoint.rollback-requested",
  "context-handoff.updated",
  "context-transfer.created",
  "context-transfer.updated",
]);

const truncate = (text: string) =>
  text.length <= MAX_LABEL ? text : `${text.slice(0, MAX_LABEL - 1)}…`;

const PACKAGE_MANAGER = [
  "add",
  "build",
  "ci",
  "dev",
  "exec",
  "i",
  "install",
  "lint",
  "run",
  "start",
  "test",
  "typecheck",
  "run build",
  "run check",
  "run dev",
  "run fmt",
  "run format",
  "run lint",
  "run start",
  "run test",
  "run typecheck",
];

/**
 * Programs whose name is shown, with the exact command prefixes that may follow it. Any other
 * program is just "command"; a program with no prefixes shows only its name.
 */
const COMMAND_PREFIXES: Readonly<Record<string, ReadonlyArray<string>>> = {
  bun: PACKAGE_MANAGER,
  npm: PACKAGE_MANAGER,
  pnpm: PACKAGE_MANAGER,
  yarn: PACKAGE_MANAGER,
  vp: ["build", "check", "fmt", "install", "lint", "test", "test run", "run check:changed"],
  git: [
    "add",
    "checkout",
    "clone",
    "commit",
    "diff",
    "fetch",
    "log",
    "merge",
    "pull",
    "push",
    "rebase",
    "status",
  ],
  cargo: ["build", "check", "fetch", "fmt", "run", "test"],
  go: ["build", "fmt", "run", "test"],
  swift: ["build", "test"],
  expo: ["prebuild", "run", "start"],
  playwright: ["test"],
  pod: ["install"],
  bundle: ["install"],
  pip: ["install"],
  ...Object.fromEntries(
    [
      "cat cmake cp curl deno docker echo eslint find gradle gradlew grep jest ls make mkdir mv",
      "node npx oxlint prettier pytest python python3 rg rm ruff sed swiftlint tsc uv vite",
      "vitest xcodebuild",
    ]
      .join(" ")
      .split(" ")
      .map((program) => [program, []]),
  ),
};

// Codex runs each command as `/bin/zsh -lc '<command>'`; the label names the command inside.
// Spaces and tabs only: a newline would end the shell's command line.
const SHELL_PREFIX = /^[ \t]*(?:\S*\/)?(?:ba|z|da)?sh[ \t]+-l?c[ \t]+(["'])/;
// Inside double quotes a backslash escapes the next character; single quotes have no escapes.
const DOUBLE_QUOTED = /^(?:[^"\\]|\\[^])*"/;
function unwrapShell(input: string): string {
  const prefix = SHELL_PREFIX.exec(input);
  if (prefix === null) return input;
  const body = input.slice(prefix[0].length);
  const close =
    prefix[1] === "'" ? body.indexOf("'") : (DOUBLE_QUOTED.exec(body)?.[0].length ?? 0) - 1;
  // Only a quoted operand with nothing after its closing quote is unwrapped.
  if (close === -1 || body.slice(close + 1).trim() !== "") return input;
  return body.slice(0, close);
}

/**
 * A command reduced to a known program and the longest allowlisted prefix of its leading words,
 * stopping at the first flag. Arguments, paths and values never reach a label.
 */
export function sanitizeCommand(input: string): string {
  const firstLine = unwrapShell(input).split("\n", 1)[0] ?? "";
  const [program = "", ...rest] = firstLine.trim().split(/\s+/);
  const name = program.replace(/^.*\//, "");
  const prefixes = Object.hasOwn(COMMAND_PREFIXES, name) ? COMMAND_PREFIXES[name] : undefined;
  if (prefixes === undefined) return "command";
  const flag = rest.findIndex((word) => word.startsWith("-"));
  const leading = (flag === -1 ? rest : rest.slice(0, flag)).join(" ");
  const prefix = prefixes
    .filter((candidate) => leading === candidate || leading.startsWith(`${candidate} `))
    .reduce((longest, candidate) => (candidate.length > longest.length ? candidate : longest), "");
  return prefix === "" ? name : `${name} ${prefix}`;
}

const CLASSES: ReadonlyArray<readonly [FactoryWaitClass, RegExp]> = [
  [
    "dependency_install",
    /\b(?:(?:npm|pnpm|yarn|bun|vp)\s+(?:i|install|ci|add)|pod\s+install|bundle\s+install|pip\s+install|cargo\s+fetch)\b/,
  ],
  [
    "test_run",
    /\b(?:vitest|jest|pytest|mocha|playwright\s+test|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test|vp\s+test|cargo\s+test|go\s+test|swift\s+test|xcodebuild\b.*\btest)\b/,
  ],
  [
    "lint",
    /\b(?:eslint|oxlint|biome|prettier\s+--check|swiftlint|ktlint|ruff|vp\s+(?:lint|check|fmt)|(?:npm|pnpm|yarn)\s+(?:run\s+)?lint)\b/,
  ],
  [
    "build_link",
    /\b(?:xcodebuild|gradlew?|tsc|vite\s+build|next\s+build|(?:npm|pnpm|yarn|bun|vp)\s+(?:run\s+)?build|cargo\s+build|swift\s+build|go\s+build|make|cmake|expo\s+(?:run|prebuild))\b/,
  ],
];

export function classifyCommand(input: string): FactoryWaitClass {
  const firstLine = input.split("\n", 1)[0] ?? "";
  return CLASSES.find(([, pattern]) => pattern.test(firstLine))?.[0] ?? "tool";
}

const WAIT_UNBLOCKER: Readonly<Record<FactoryWaitClass, string>> = {
  build_link: "the build",
  test_run: "tests",
  lint: "lint",
  dependency_install: "dependency install",
  tool: "a tool",
  approval: "you",
  user_input: "you",
  scheduler_slot: "a worker slot",
  unclassified: "unknown work",
};

const waitOpened = (waitId: string, waitClass: FactoryWaitClass): FactoryEventPayload => ({
  type: "wait_opened",
  waitId: waitId as never,
  waitClass,
  unblocker: WAIT_UNBLOCKER[waitClass],
  warnMs: FACTORY_WAIT_THRESHOLDS[waitClass].warnMs,
  deadlineMs: FACTORY_WAIT_THRESHOLDS[waitClass].deadlineMs,
});

const ms = (value: DateTime.Utc) => DateTime.toEpochMillis(value);

const ACTIVE = new Set(["pending", "running", "waiting"]);
const FAILED = new Set(["failed", "interrupted"]);
const DONE = new Set(["completed", "failed", "cancelled", "interrupted"]);

function closedOutcome(status: string): "completed" | "failed" | "cancelled" {
  if (status === "completed") return "completed";
  if (FAILED.has(status)) return "failed";
  return "cancelled";
}

function turnItemOps(item: OrchestrationV2TurnItem, observedAt: number): FactoryMapOp[] {
  const base = {
    op: "event" as const,
    threadId: item.threadId,
    nativeTurnRef: item.providerTurnId,
    itemKey: { itemId: item.id, status: item.status },
    observedAt,
  };
  const waitId = `item:${item.id}`;
  const action = (label: string): FactoryMapOp => ({
    ...base,
    kind: "action",
    label: truncate(label),
    payload: { type: "action", itemKind: item.type },
  });
  const toolWait = (
    label: string,
    waitClass: FactoryWaitClass,
    status: string = item.status,
    signature?: string,
    command?: string,
  ) => {
    const keyed = command === undefined ? {} : { command };
    if (ACTIVE.has(status)) {
      return [
        {
          ...base,
          ...keyed,
          kind: "wait_opened" as const,
          label,
          payload: waitOpened(waitId, waitClass),
        },
      ];
    }
    if (!DONE.has(status)) return [];
    const outcome = closedOutcome(status);
    return [
      {
        ...base,
        ...keyed,
        kind: "wait_closed" as const,
        label,
        payload: {
          type: "wait_closed" as const,
          waitId: waitId as never,
          outcome,
          ...(outcome === "failed" && signature !== undefined
            ? { failureSignature: signature }
            : {}),
        },
      },
      action(outcome === "completed" ? `Ran ${label}` : `${label} ${outcome}`),
    ];
  };
  switch (item.type) {
    case "command_execution": {
      const label = sanitizeCommand(item.input);
      const waitClass = classifyCommand(item.input);
      // A command that completes with a failing exit is a failure for the streak (D5).
      const failed =
        item.outputIndicatesFailure === true ||
        (item.exitCode !== undefined && item.exitCode !== 0);
      const status = item.status === "completed" && failed ? "failed" : item.status;
      return toolWait(
        label,
        waitClass,
        status,
        `${waitClass}:${label} exit ${item.exitCode ?? "?"}`,
        unwrapShell(item.input).trim(),
      );
    }
    case "dynamic_tool":
      return toolWait(truncate(item.toolName ?? item.title ?? "tool"), "tool");
    case "web_search":
      return toolWait("web search", "tool");
    case "file_search":
      return toolWait("file search", "tool");
    case "file_change":
      return item.status === "completed"
        ? [action(`Edited ${item.fileName.replace(/^.*\//, "")}`)]
        : [];
    case "assistant_message":
      return item.status === "completed" ? [action("Replied")] : [];
    case "reasoning":
      return item.status === "completed" ? [action("Reasoned")] : [];
    case "checkpoint":
      return item.status === "completed" ? [action("Checkpoint saved")] : [];
    case "subagent":
    case "thread_created":
      return item.status === "completed"
        ? [action(`Started ${item.type === "subagent" ? "a subagent" : "a thread"}`)]
        : [];
    default:
      // Plans, todos, notices, compaction and request mirrors: no work progress of their own.
      return [];
  }
}

export function mapUpstreamEvent(stored: OrchestrationV2StoredEvent): FactoryMapOp[] {
  const event = stored.event;
  const threadId = event.threadId;
  const observedAt = ms(event.occurredAt);
  switch (event.type) {
    case "thread.created":
    case "thread.metadata-updated": {
      const thread = event.payload;
      const lineage = thread.lineage;
      const subagent = lineage.relationshipToParent === "subagent";
      // A workflow step starts as its own root with no parent; its run is the request.
      const workflowRunId =
        lineage.workflowStep === true ? (thread.workflowRun?.runId ?? null) : null;
      const projectId =
        typeof thread.projectId === "string" && thread.projectId.trim().length > 0
          ? thread.projectId.trim()
          : undefined;
      return [
        {
          op: "place_thread",
          threadId: thread.id,
          requestThreadId: subagent ? lineage.rootThreadId : thread.id,
          workflowRunId,
          parentThreadId: subagent ? lineage.parentThreadId : null,
          label: truncate(thread.title || "Thread"),
          ...(projectId !== undefined ? { projectId } : {}),
        },
      ];
    }
    case "run-attempt.created":
    case "run-attempt.updated":
      return [
        {
          op: "attempt",
          threadId,
          attemptId: event.payload.id,
          runId: event.payload.runId,
          phase:
            event.payload.status === "pending"
              ? "queued"
              : event.payload.status === "running"
                ? "running"
                : "ended",
        },
      ];
    case "provider-session.attached":
      return [{ op: "session_attached", threadId, sessionId: event.payload.id }];
    case "provider-turn.updated": {
      const turn = event.payload;
      // A turn outside any run attempt has no factory attempt to fence it.
      if (turn.runAttemptId === null) return [];
      if (turn.status === "running") {
        return [
          {
            op: "turn",
            threadId,
            attemptId: turn.runAttemptId,
            nativeTurnRef: turn.id,
            phase: "started",
            label: "Turn started",
            // Upstream's own times, so a catch-up replay keeps when the turn really ran.
            observedAt: turn.startedAt === null ? observedAt : ms(turn.startedAt),
          },
        ];
      }
      if (turn.status === "pending") return [];
      return [
        {
          op: "turn",
          threadId,
          attemptId: turn.runAttemptId,
          nativeTurnRef: turn.id,
          phase: "ended",
          label: turn.status === "completed" ? "Turn finished" : `Turn ${turn.status}`,
          observedAt: turn.completedAt === null ? observedAt : ms(turn.completedAt),
        },
      ];
    }
    case "turn-item.updated":
      return turnItemOps(event.payload, ms(event.payload.updatedAt));
    case "runtime-request.updated": {
      const request = event.payload;
      const waitClass: FactoryWaitClass = request.kind === "user_input" ? "user_input" : "approval";
      const label = waitClass === "approval" ? "Approval requested" : "Question for you";
      const base = {
        op: "event" as const,
        threadId,
        nativeTurnRef: request.providerTurnId,
        itemKey: { itemId: `request:${request.id}`, status: request.status },
        observedAt,
        label,
      };
      return request.status === "pending"
        ? [
            {
              ...base,
              kind: "wait_opened",
              payload: waitOpened(`request:${request.id}`, waitClass),
            },
          ]
        : [
            {
              ...base,
              kind: "wait_closed",
              payload: {
                type: "wait_closed",
                waitId: `request:${request.id}` as never,
                outcome: request.status === "resolved" ? "completed" : "cancelled",
              },
            },
          ];
    }
    case "checkpoint.captured":
      return [];
    default: {
      if (NOT_ACTIVITY.has(event.type)) return [];
      return [
        {
          op: "event",
          threadId,
          nativeTurnRef: null,
          itemKey: null,
          kind: "unknown",
          label: "Unmapped upstream event",
          payload: {
            type: "unknown",
            upstreamType: truncate(event.type),
            droppedBytes: new TextEncoder().encode(JSON.stringify(event.payload ?? null))
              .byteLength,
          },
          observedAt,
        },
      ];
    }
  }
}

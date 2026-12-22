import { graphemePrefix } from "@t3tools/shared/graphemes";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { createFileRoute } from "@tanstack/react-router";

import { readFactoryLocation } from "../factory/workspace/factoryLocation";
import { readWorkflowPane } from "../components/workflows/workflowPane.logic";
import { WorkflowsPage, type WorkflowsSearch } from "../components/workflows/WorkflowsPage";

const PARAM_MAX = 200;

const sliceParam = (value: unknown) => {
  if (typeof value !== "string") return undefined;
  let sliced = value;
  if (value.length > PARAM_MAX) {
    let end = graphemePrefix(value, PARAM_MAX).length;
    // A blank whole-cluster prefix falls back to the code-point cut, so a nonblank explicit env stays explicit.
    if (!value.slice(0, end).trim()) {
      end = splitsSurrogatePair(value, PARAM_MAX) ? PARAM_MAX - 1 : PARAM_MAX;
    }
    sliced = value.slice(0, end);
  }
  return sliced.trim() ? sliced : undefined;
};

export const Route = createFileRoute("/_chat/workflows")({
  validateSearch: (raw: Record<string, unknown>): WorkflowsSearch => {
    const location = readFactoryLocation(raw);
    const invalid =
      !location.factoryProject &&
      (raw.factoryProject !== undefined ||
        raw.request !== undefined ||
        raw.section !== undefined ||
        raw.factory === "invalid" ||
        (raw.factory === "projects" &&
          raw.env !== undefined &&
          (typeof raw.env !== "string" ||
            raw.env.length > 200 ||
            !raw.env.trim() ||
            raw.env.trim() !== raw.env ||
            /[\p{Cc}\p{Cs}]/u.test(raw.env))));
    return {
      factory: invalid ? "invalid" : raw.factory === "projects" ? "projects" : undefined,
      // Always set so a number or blank in the URL cannot fall through from the unvalidated search.
      env: invalid ? undefined : sliceParam(raw.env),
      ...location,
      run: sliceParam(raw.run),
      ...readWorkflowPane(raw.pane, raw.tab),
      ...(raw.view === "queue" ? { view: "queue" as const } : {}),
      ...(raw.view === "queue" && raw.detail === "run" ? { detail: "run" as const } : {}),
      ...(raw.definitions === "all"
        ? { definitions: "all" as const }
        : raw.definitions === true || raw.definitions === "true"
          ? { definitions: true }
          : {}),
      // Kept whole: a cut name would open, and save over, a different file.
      file: typeof raw.file === "string" && raw.file.trim() ? raw.file : undefined,
    };
  },
  component: WorkflowsPage,
});

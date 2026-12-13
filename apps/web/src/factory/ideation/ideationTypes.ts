import { msg } from "gt-react";

export type IdeationStage =
  | "discuss"
  | "feasibility"
  | "plan"
  | "draft"
  | "spec_review"
  | "revise"
  | "ready_for_build";

export type QuestionAudience = "product" | "engineer";
export type QuestionStatus = "open" | "answered" | "overridden";
export type AnsweredByMode = "yolo" | "yeet" | "routine" | "wait" | "carry";

export interface IdeationQuestionView {
  readonly questionId: string;
  readonly text: string;
  readonly audience: QuestionAudience;
  readonly ownerDecides: boolean;
  readonly isSetup: boolean;
  readonly recommended: string | null;
  readonly options?: ReadonlyArray<string>;
  readonly whyItMatters?: string | null;
  readonly status: QuestionStatus;
  readonly answerText: string | null;
  readonly answeredBy: string | null;
  readonly answeredRole: string | null;
  readonly answeredByMode: AnsweredByMode | null;
  readonly answerSeq: number;
}

export interface IdeationShortPathOffer {
  readonly offeredVersion: number;
  readonly reason: string;
}

export interface IdeationDraftItem {
  readonly id: string;
  readonly title: string;
  readonly summary?: string;
  readonly dependsOn?: ReadonlyArray<string>;
}

export const STAGE_LABELS: Readonly<Record<IdeationStage, string>> = {
  discuss: msg("Understanding"),
  feasibility: msg("Feasibility report"),
  plan: msg("Plan"),
  draft: msg("Draft tickets"),
  spec_review: msg("Spec review"),
  revise: msg("Revised spec"),
  ready_for_build: msg("Ready for build"),
};

export const MODE_PROVENANCE_LABELS: Readonly<Record<AnsweredByMode, string>> = {
  yolo: "Answered by Factory (YOLO mode)",
  yeet: "Answered by Factory (YEET mode)",
  routine: "Answered by Factory (YOLO mode, routine product choice)",
  wait: "Answered by Factory (YOLO mode, after 1 hour wait)",
  carry: "Answered by Factory (recommended, carried on accept)",
};

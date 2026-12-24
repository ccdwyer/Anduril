import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_IDEATION_WS_METHODS,
  type FactoryIdeationAcceptVersionInput,
  type FactoryIdeationApproveDraftsInput,
  type FactoryIdeationOverrideAnswerInput,
  type FactoryIdeationSelectShortPathInput,
  type FactoryIdeationStartSessionInput,
  type FactoryIdeationSubmitAnswersInput,
  type FactoryIdeationSubmitScreenshotAnnotationsInput,
  type FactoryIdeationToggleModeInput,
} from "@t3tools/contracts/factoryIdeation";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../../connection/runtime";

const ideationLabel = (name: string) => `environment-data:factory:ideation-${name}`;

/** Typed WS RPC queries and commands for all 11 `FACTORY_IDEATION_WS_METHODS`. */
export const factoryIdeationEnvironment = {
  getSession: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: ideationLabel("get-session"),
    tag: FACTORY_IDEATION_WS_METHODS.getSession,
  }),
  listScreenshotAnnotations: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: ideationLabel("list-screenshot-annotations"),
    tag: FACTORY_IDEATION_WS_METHODS.listScreenshotAnnotations,
  }),
  startSession: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: ideationLabel("start-session"),
    tag: FACTORY_IDEATION_WS_METHODS.startSession,
  }),
  submitAnswers: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: ideationLabel("submit-answers"),
    tag: FACTORY_IDEATION_WS_METHODS.submitAnswers,
  }),
  overrideAnswer: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: ideationLabel("override-answer"),
    tag: FACTORY_IDEATION_WS_METHODS.overrideAnswer,
  }),
  acceptVersion: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: ideationLabel("accept-version"),
    tag: FACTORY_IDEATION_WS_METHODS.acceptVersion,
  }),
  selectShortPath: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: ideationLabel("select-short-path"),
    tag: FACTORY_IDEATION_WS_METHODS.selectShortPath,
  }),
  approveDrafts: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: ideationLabel("approve-drafts"),
    tag: FACTORY_IDEATION_WS_METHODS.approveDrafts,
  }),
  setYolo: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: ideationLabel("set-yolo"),
    tag: FACTORY_IDEATION_WS_METHODS.setYolo,
  }),
  setYeet: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: ideationLabel("set-yeet"),
    tag: FACTORY_IDEATION_WS_METHODS.setYeet,
  }),
  submitScreenshotAnnotations: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: ideationLabel("submit-screenshot-annotations"),
    tag: FACTORY_IDEATION_WS_METHODS.submitScreenshotAnnotations,
  }),
};

export const startFactoryIdeationSession = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryIdeationStartSessionInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryIdeationEnvironment.startSession,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const submitFactoryIdeationAnswers = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryIdeationSubmitAnswersInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryIdeationEnvironment.submitAnswers,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const overrideFactoryIdeationAnswer = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryIdeationOverrideAnswerInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryIdeationEnvironment.overrideAnswer,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const acceptFactoryIdeationVersion = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryIdeationAcceptVersionInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryIdeationEnvironment.acceptVersion,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const selectFactoryIdeationShortPath = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryIdeationSelectShortPathInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryIdeationEnvironment.selectShortPath,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const approveFactoryIdeationDrafts = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryIdeationApproveDraftsInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryIdeationEnvironment.approveDrafts,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const setFactoryIdeationYolo = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryIdeationToggleModeInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryIdeationEnvironment.setYolo,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const setFactoryIdeationYeet = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryIdeationToggleModeInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryIdeationEnvironment.setYeet,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const submitFactoryScreenshotAnnotations = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryIdeationSubmitScreenshotAnnotationsInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryIdeationEnvironment.submitScreenshotAnnotations,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

import { CommandId, MessageId } from "@t3tools/contracts";

const PREFIX = "factory-steer:";

/**
 * The upstream message (and command) id of one steering hand-off: the provider turn it may join
 * and the hand-off, each URI-encoded, so upstream can check the turn and its signals map back.
 */
export const factorySteerMessageId = (input: {
  readonly providerTurnId: string;
  readonly deliveryId: string;
}): MessageId =>
  MessageId.make(
    `${PREFIX}${encodeURIComponent(input.providerTurnId)}/${encodeURIComponent(input.deliveryId)}`,
  );

/** Upstream never re-sends such a message as a turn of its own; routing owns its fallback. */
export const isFactorySteerMessage = (messageId: string): boolean => messageId.startsWith(PREFIX);

const decode = (part: string | undefined): string | null => {
  if (part === undefined || part === "") return null;
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
};

/** A hand-off id is `<commandId>#<seq>` (SteeringRouting). */
export const factorySteerDelivery = (
  messageId: string,
): {
  readonly providerTurnId: string;
  readonly commandId: CommandId;
  readonly deliveryId: string;
} | null => {
  if (!isFactorySteerMessage(messageId)) return null;
  const parts = messageId.slice(PREFIX.length).split("/");
  if (parts.length !== 2) return null;
  const providerTurnId = decode(parts[0]);
  const deliveryId = decode(parts[1]);
  if (providerTurnId === null || deliveryId === null) return null;
  const hash = deliveryId.lastIndexOf("#");
  if (hash <= 0) return null;
  return { providerTurnId, commandId: CommandId.make(deliveryId.slice(0, hash)), deliveryId };
};

const CONTINUATION_PREFIX = "factory-continuation:";

/**
 * B1-14: the upstream message (and command) id of the one continuation for an ended turn of an
 * attempt, so a repeated start replays its receipt instead of starting a second run.
 */
export const factoryContinuationMessageId = (input: {
  readonly attemptId: string;
  readonly fromTurnEpoch: number;
}): MessageId =>
  MessageId.make(
    `${CONTINUATION_PREFIX}${encodeURIComponent(input.attemptId)}/${input.fromTurnEpoch}`,
  );

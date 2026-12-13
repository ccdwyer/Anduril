import type { FactoryIdeationSessionView } from "@t3tools/contracts";

interface UnsentInput {
  readonly input: { readonly text: string; readonly fromApproval: boolean };
  readonly editingVersion: string | null | undefined;
  readonly wording: string | undefined;
  readonly platform: "web" | "ios" | "android" | undefined;
  /** Unsent answers to one session revision's questions. */
  readonly answers:
    | { readonly revision: string; readonly values: Readonly<Record<string, string>> }
    | undefined;
  // The session the text was typed against, so a later revision still discards it.
  readonly previous: FactoryIdeationSessionView | null;
}

// The Plan a change panel remounts per chat. Unsent text survives switching chats, not a reload.
export const unsentByChat = new Map<string, UnsentInput>();

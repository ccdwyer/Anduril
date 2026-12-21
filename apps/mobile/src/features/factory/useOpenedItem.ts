import { useState } from "react";

// A poll may remove the row before the server replies to the decision that closed it.
// `follows` marks rows with nothing to decide here, which show what the server says now.
export function useOpenedItem<T>(
  current: T | undefined,
  available = true,
  follows?: (row: T) => boolean,
) {
  const [row, setRow] = useState(() => current);
  const [note, setNote] = useState("");
  if (!available && row) {
    setRow(undefined);
    setNote("");
  }
  const following = available && row !== undefined && follows?.(row) === true;
  if (following && current !== undefined && current !== row) setRow(current);
  return { row: following ? current : available ? row : undefined, note, setNote };
}

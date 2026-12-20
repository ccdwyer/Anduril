import { useState } from "react";

// A poll may remove the row before the server replies to the decision that closed it.
export function useOpenedItem<T>(current: T | undefined, available = true) {
  const [row, setRow] = useState(() => current);
  const [note, setNote] = useState("");
  if (!available && row) {
    setRow(undefined);
    setNote("");
  }
  return { row: available ? row : undefined, note, setNote };
}

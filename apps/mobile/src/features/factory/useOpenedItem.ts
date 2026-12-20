import { useState } from "react";

// A poll may remove the row before the server replies to the decision that closed it.
export function useOpenedItem<T>(current: T | undefined) {
  const [row] = useState(() => current);
  const [note, setNote] = useState("");
  return { row, note, setNote };
}

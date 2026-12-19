import { useGT } from "gt-react";
import type { ReactNode } from "react";

export function TechnicalDetails({ children }: { children: ReactNode }) {
  const gt = useGT();
  return (
    <details className="min-w-0 space-y-1 wrap-anywhere text-2xs text-muted-foreground">
      <summary className="cursor-pointer">{gt`Technical details`}</summary>
      {children}
    </details>
  );
}

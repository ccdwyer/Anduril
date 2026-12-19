import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { T } from "gt-react";
import { useContext, type ReactNode } from "react";

import { environmentCatalog } from "../connection/catalog";
import { isElectron } from "../env";
import { WorkspacePageHeader } from "./WorkspacePageHeader";
import { Button } from "./ui/button";
import { Empty, EmptyHeader, EmptyTitle } from "./ui/empty";
import { SidebarInset } from "./ui/sidebar";

export function CatalogRecovery({ children }: { children?: ReactNode }) {
  const registry = useContext(RegistryContext);
  const failure = useAtomValue(environmentCatalog.catalogFailureAtom);
  const ready = useAtomValue(environmentCatalog.catalogValueAtom, (catalog) => catalog.isReady);
  if (ready || !failure) return children ?? null;
  return (
    <SidebarInset className="h-dvh">
      {isElectron ? <WorkspacePageHeader electron /> : null}
      <Empty>
        <EmptyHeader role="alert">
          <EmptyTitle>
            <T>Could not read saved connections.</T>
          </EmptyTitle>
        </EmptyHeader>
        <Button onClick={() => environmentCatalog.retryCatalog(registry)}>
          <T>Try again</T>
        </Button>
      </Empty>
    </SidebarInset>
  );
}

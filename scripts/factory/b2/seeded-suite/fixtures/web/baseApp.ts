// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes deterministic fixture buildId digests for reset verification.
import * as NodeCrypto from "node:crypto";

import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";

import type { FixtureAppProbeSnapshot } from "../../schema.ts";

/**
 * Reproducible React + Vite (`react-ts`) base reference fixture for the 20 web cases in B2-7.
 * Every case resets from this clean base state and applies an isolated deterministic patch.
 */
export const WEB_BASE_TEMPLATE_FILES: Readonly<Record<string, string>> = {
  "package.json": JSON.stringify(
    {
      name: "b2-web-reference-fixture",
      private: true,
      version: "1.0.0",
      type: "module",
      scripts: {
        dev: "vite",
        build: "tsc && vite build",
        preview: "vite preview --host 127.0.0.1 --port 4173 --strictPort",
      },
      dependencies: {
        react: "^19.0.0",
        "react-dom": "^19.0.0",
      },
      devDependencies: {
        "@vitejs/plugin-react": "^4.3.0",
        typescript: "^5.8.0",
        vite: "^6.0.0",
      },
    },
    null,
    2,
  ),
  "index.html": `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Factory Storefront</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`,
  "src/App.tsx": `export function App() {
  return (
    <main>
      <h1>Factory Storefront</h1>
      <p data-testid="subtotal">$24.50</p>
      <button data-testid="primary-cta" aria-label="Checkout">Checkout</button>
    </main>
  );
}
`,
};

export interface WebFixtureState {
  readonly files: Readonly<Record<string, string>>;
  readonly probe: FixtureAppProbeSnapshot;
}

export const computeWebFixtureBuildId = (
  files: Readonly<Record<string, string>>,
  patchTag: string,
): typeof TrimmedNonEmptyString.Type => {
  const hash = NodeCrypto.createHash("sha256");
  hash.update(patchTag);
  for (const key of Object.keys(files).sort()) {
    hash.update(key);
    hash.update(files[key] ?? "");
  }
  return TrimmedNonEmptyString.make(`web-fixture:${hash.digest("hex").slice(0, 24)}`);
};

/** Returns a fresh, clean baseline React/Vite fixture state (idempotent deterministic reset). */
export const createCleanWebFixtureState = (): WebFixtureState => {
  const files = { ...WEB_BASE_TEMPLATE_FILES };
  return {
    files,
    probe: {
      buildId: computeWebFixtureBuildId(files, "base"),
      patchSummary: "clean-base",
      routeAfterNav: "/settings",
      visibleText: "Factory Storefront Subtotal: $24.50 Status: Ready",
      elements: {
        "header-title": {
          present: true,
          visible: true,
          disabled: false,
          ariaLabel: "Factory Storefront",
          inViewport: true,
        },
        "primary-cta": {
          present: true,
          visible: true,
          disabled: false,
          ariaLabel: "Checkout",
          inViewport: true,
        },
        "search-input": {
          present: true,
          visible: true,
          disabled: false,
          ariaLabel: "Search items",
          inViewport: true,
        },
        "save-button": {
          present: true,
          visible: true,
          disabled: false,
          ariaLabel: "Save preferences",
          inViewport: true,
        },
      },
      counterAfterClick: 2,
      invalidFormRejected: true,
      validFormAccepted: true,
      calculatedValue: "$24.50",
      runtimeExceptions: [],
      horizontalOverflowPx: 0,
      persistedAfterReload: "saved-note-v1",
    },
  };
};

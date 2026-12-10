import * as NodeURL from "node:url";

import { defineConfig } from "vite-plus";

export default defineConfig({
  root: NodeURL.fileURLToPath(new URL(".", import.meta.url)),
  resolve: {
    alias: {
      "@t3tools/factory-intake-sdk": NodeURL.fileURLToPath(
        new URL("../../packages/factory-intake-sdk/src/index.ts", import.meta.url),
      ),
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});

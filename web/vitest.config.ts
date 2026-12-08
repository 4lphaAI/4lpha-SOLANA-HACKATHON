import { configDefaults, defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL(".", import.meta.url)) } },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts", "test/**/*.test.tsx", "test/**/*.test.mjs"],
    // The live model eval costs money and needs keys: it is collected only when SIGMA_LIVE_EVAL=1,
    // so a normal run reports nothing skipped.
    exclude: [...configDefaults.exclude, ...(process.env.SIGMA_LIVE_EVAL === "1" ? [] : ["test/eval/live-scenarios.test.ts"])],
  },
});

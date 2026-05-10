import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: ["Original/**", "node_modules/**", "dist/**"],
    coverage: {
      provider: "v8",
      include: ["constants.ts", "path-utils.ts", "lib.ts", "index.ts"],
      exclude: ["Original/**", "dist/**", "**/*.test.ts", "vitest.config.ts"],
      thresholds: {
        perFile: true,
        lines: 80,
        functions: 80,
        branches: 70,
        statements: 80,
      },
    },
  },
});

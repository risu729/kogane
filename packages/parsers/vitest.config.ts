import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      provider: "istanbul",
      include: ["src/**/*.{ts,tsx,js,mjs}"],
      exclude: ["src/**/*.d.ts"],
      reporter: ["text", "lcov", "json-summary", "json"],
      reportOnFailure: true,
    },
  },
});

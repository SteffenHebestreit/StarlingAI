import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["src/**/*.test.ts"],
    // A process for each test file, as the service is one. Vitest's own default is a thread since version 5.
    pool: "forks",
    testTimeout: 60000,
  },
});
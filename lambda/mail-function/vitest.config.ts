import { defineConfig } from "vitest/config";

/** Suites that take a store run once per implementation (test/harness.ts reads MAIL_TEST_STORE). */
const storeSuites = ["test/service.test.ts", "test/service-integrity.test.ts", "test/store-contract.test.ts", "test/inbound-shapes.test.ts"];

export default defineConfig({
  test: {
    testTimeout: 30000,
    hookTimeout: 30000,
    fileParallelism: false,
    // Tests assert on the logger with spies; keep the run's output clean.
    env: { POWERTOOLS_LOG_LEVEL: "SILENT" },
    projects: [
      { extends: true, test: { name: "units", include: ["test/**/*.test.ts"], exclude: storeSuites } },
      { extends: true, test: { name: "memory", include: storeSuites, env: { MAIL_TEST_STORE: "memory" } } },
      // Needs Java 17 and scripts/fetch-dynamodb-local.sh; fails (not skips) when they are missing.
      { extends: true, test: { name: "dynamodb", include: storeSuites, env: { MAIL_TEST_STORE: "dynamodb" } } },
    ],
  },
});

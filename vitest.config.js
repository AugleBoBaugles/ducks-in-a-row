// vitest.config.js
// Separate config for Vitest so it runs from the project root and finds
// the tests/ directory — not from client/ like vite.config.js does.

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    root: ".",
    include: ["tests/**/*.test.js"],
    exclude: ["tests/e2e/**"],
    environment: "node",
    // The integration suite makes dozens of requests from one IP; raise the
    // per-IP limit so tests exercise routes, not the rate limiter.
    env: { RATE_LIMIT_PER_10_MIN: "1000" },
  },
});

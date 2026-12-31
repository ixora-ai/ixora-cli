import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Not the test copies in worktrees under .claude/.
    include: ["tests/**/*.test.{ts,tsx}"],
    globals: true,
    clearMocks: true,
    setupFiles: ["tests/setup.ts"],
  },
});

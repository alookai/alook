import { defineConfig } from "vitest/config";
import { fsModuleCachePath } from "../../vitest.shared.mts";

const isCi = Boolean(process.env.CI && process.env.CI !== "0" && process.env.CI !== "false");

export const DAEMON_PACKED_TESTS = [
  "src/version.packed.test.ts",
  "src/agent-driver-bundle.packed.test.ts",
  "src/cli/daemon-self-update.real.test.ts",
  "src/managed-slot.packed.test.ts",
] as const;

export default defineConfig({
  test: {
    name: "daemon-node",
    // Unit tests live next to sources as *.test.ts. Real-infra integration
    // tests live in ../../tests/integration/daemon/ and run separately via
    // `pnpm test:integration` (not part of this config's include).
    // Build/pack tests that mutate src/daemon/dist run serially in
    // vitest.packed.config.mts (groupOrder: 2, fileParallelism: false).
    include: ["src/**/*.test.ts"],
    exclude: [...DAEMON_PACKED_TESTS],
    environment: "node",
    testTimeout: 10_000,
    sequence: { groupOrder: 1 },
    fsModuleCache: true,
    fsModuleCachePath,
    ...(isCi ? { silent: "passed-only" as const } : {}),
  },
});

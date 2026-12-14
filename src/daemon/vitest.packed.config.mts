import { defineConfig } from "vitest/config";
import { fsModuleCachePath } from "../../vitest.shared.mts";
import { DAEMON_PACKED_TESTS } from "./vitest.config.mts";

const isCi = Boolean(process.env.CI && process.env.CI !== "0" && process.env.CI !== "false");

export default defineConfig({
  test: {
    name: "daemon-pack",
    // Build/pack tests mutate src/daemon/dist via `pnpm pack` / `pnpm run build`
    // and must run serially after parallel `daemon-node` tests (groupOrder: 1).
    include: [...DAEMON_PACKED_TESTS],
    environment: "node",
    testTimeout: 10_000,
    fileParallelism: false,
    sequence: { groupOrder: 2 },
    fsModuleCache: true,
    fsModuleCachePath,
    ...(isCi ? { silent: "passed-only" as const } : {}),
  },
});

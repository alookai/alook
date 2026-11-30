import { defineConfig } from "vitest/config"

const isCi = Boolean(process.env.CI && process.env.CI !== "0" && process.env.CI !== "false")

export default defineConfig({
  test: {
    globals: true,
    css: { include: [/\?raw(?:&|$)/] },
    environment: "node",
    ...(isCi ? { silent: "passed-only" as const } : {}),
  },
})

import path from "node:path"
import { webTestConfig } from "./vitest.shared.mts"

export default webTestConfig({
  test: {
    name: "web-node",
    pool: "forks",
    isolate: false,
    setupFiles: [path.resolve(import.meta.dirname, "../../scripts/ci/vitest-isolate-cleanup.mjs")],
    server: { deps: { inline: ["better-auth"] } },
    include: ["src/**/*.test.{ts,tsx}"],
    exclude: ["**/*.dom.test.{ts,tsx}", "src/test/e2e/**", "src/test/e2e-ui/**", "src/test/architecture/**", "src/**/*.architecture.test.ts", "src/test/e2e-*.test.ts"],
  },
})

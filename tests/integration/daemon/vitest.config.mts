import { defineConfig, mergeConfig } from "vitest/config"
import { resolve } from "path"
import shared from "../../../vitest.shared.mts"

const dir = resolve(import.meta.dirname)
const root = resolve(dir, "../../../")

// No `@alook/daemon` alias: daemon internals (`WsControlChannel`,
// `startCredentialProxy`/`CredentialBroker`, `createProxyServerApi`) have no
// package-level barrel export for this — test files import them via plain
// relative paths straight into `src/daemon/src/**`, same as the package's own
// unit tests do.
export default mergeConfig(shared, defineConfig({
  resolve: {
    alias: {
      "@alook/shared/child-env": resolve(root, "src/shared/src/lib/child-env.ts"),
      "@alook/shared/community-cli-contract": resolve(root, "src/shared/src/community/cli-contract.ts"),
      "@alook/shared/community-local-clones-ref": resolve(root, "src/shared/src/community/local-clones-ref.ts"),
      "@alook/shared/email-trigger-contract": resolve(root, "src/shared/src/contracts/email-trigger-contract.ts"),
      "@alook/shared/lib/discriminator": resolve(root, "src/shared/src/lib/discriminator.ts"),
      "@alook/shared/page-zip": resolve(root, "src/shared/src/community/page-zip.ts"),
      "@alook/test-utils": resolve(root, "tests/utils/src/index.ts"),
      "@alook/shared": resolve(root, "src/shared/src/index.ts"),
    },
  },
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    include: [`${dir}/**/*.test.ts`],
    setupFiles: [`${dir}/setup.ts`],
    fileParallelism: false,
  },
}))

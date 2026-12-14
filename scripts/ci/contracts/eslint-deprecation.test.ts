import { fileURLToPath } from "node:url"
import { describe, it } from "vitest"
import { verifyDeprecatedReferences } from "./eslint-deprecation-fixture.mjs"

const packages = [
  {
    name: "Web main, Blog, Auth and JavaScript scripts",
    path: "../../../src/web/",
    existing: [
      "src/components/community/messages/composer/composer-accessory-rail.dom.test.tsx",
      "src/lib/authenticated-context-menu-policy.ts",
    ],
    locations: [
      { directory: "src", extension: ".ts" },
      { directory: "src", extension: ".test.ts" },
      { directory: "src", extension: ".test.tsx" },
      { directory: "src/app/.well-known", extension: ".ts" },
      { directory: "blog/src", extension: ".ts", group: "blog" },
      { directory: "auth", extension: ".ts", group: "auth" },
      { directory: "auth", extension: ".test.ts", group: "auth" },
      { directory: "scripts", extension: ".mjs" },
    ],
  },
  {
    name: "Storybook stories and tooling",
    path: "../../../src/storybook/",
    locations: [
      { directory: "stories", extension: ".ts" },
      { directory: "scripts", extension: ".mjs" },
    ],
  },
  {
    name: "App source and tests",
    path: "../../../src/app/",
    locations: [{ directory: "src", extension: ".test.ts" }],
  },
  {
    name: "Daemon source, tests, config and JavaScript tooling",
    path: "../../../src/daemon/",
    locations: [
      { directory: "src", extension: ".ts" },
      { directory: "src", extension: ".test.ts" },
      { directory: ".", extension: ".config.ts" },
      { directory: "scripts", extension: ".mjs" },
    ],
  },
  {
    name: "independent agent-driver source, tests and JavaScript tooling",
    path: "../../../src/daemon/agent-driver/",
    locations: [
      { directory: "src", extension: ".ts" },
      { directory: "src", extension: ".test.ts" },
      { directory: "scripts", extension: ".mjs" },
    ],
  },
  {
    name: "API worker source",
    path: "../../../src/api/",
    locations: [{ directory: "src", extension: ".ts" }],
  },
  {
    name: "Shared package source",
    path: "../../../src/shared/",
    locations: [{ directory: "src", extension: ".ts" }],
  },
  {
    name: "WS-DO worker source",
    path: "../../../src/ws-do/",
    locations: [{ directory: "src", extension: ".ts" }],
  },
  {
    name: "Email worker source",
    path: "../../../src/email-worker/",
    locations: [{ directory: "src", extension: ".ts" }],
  },
  {
    name: "Queue worker source",
    path: "../../../src/queue-worker/",
    locations: [{ directory: "src", extension: ".ts" }],
  },
]

describe("deprecated API lint errors", () => {
  for (const scope of packages) {
    it.concurrent(`rejects deprecated local and dependency APIs and accepts replacements in ${scope.name}`, async () => {
      await verifyDeprecatedReferences(fileURLToPath(new URL(scope.path, import.meta.url)), scope.locations, "existing" in scope ? scope.existing : [])
    }, 180_000)
  }
})

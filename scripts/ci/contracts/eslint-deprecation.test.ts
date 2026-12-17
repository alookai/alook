import { existsSync, realpathSync } from "node:fs"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { runLint, verifyDeprecatedReferences } from "./eslint-deprecation-fixture.mjs"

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

type Invocation = Parameters<typeof runLint>[0]

const root = realpathSync(resolve(import.meta.dirname, "../../.."))
const web = join(root, "src/web")

describe("deprecated API lint errors", () => {
  for (const scope of packages) {
    it.concurrent(`rejects deprecated local and dependency APIs and accepts replacements in ${scope.name}`, async () => {
      const original = realpathSync(fileURLToPath(new URL(scope.path, import.meta.url)))
      const existing = scope.existing ?? []
      const controls = existing.map(path => join(original, path))
      const probes: string[] = []
      const privateRoots = new Set<string>()
      const observedLocations: string[] = []
      const expectedLocations = scope.locations.flatMap(({ directory, extension }) =>
        [join(directory, extension), join(directory, extension)],
      )
      const observedControls: string[] = []
      await verifyDeprecatedReferences(original, scope.locations, existing, (job: Invocation) => {
        const targets = job.args.slice(job.args.indexOf(".oxlintrc.json") + 1)
        if (job.cwd === original) {
          observedControls.push(...targets)
        } else {
          const cwd = realpathSync(job.cwd)
          expect(cwd.startsWith(root + sep)).toBe(false)
          expect(cwd.endsWith(sep + relative(root, original))).toBe(true)
          privateRoots.add(resolve(cwd, relative(original, root)))
          for (const path of targets) {
            expect(realpathSync(path).startsWith(cwd + sep)).toBe(true)
            const name = basename(path)
            observedLocations.push(join(relative(cwd, dirname(path)), name.slice(name.indexOf("."))))
            probes.push(path)
          }
        }
        return runLint(job)
      })
      expect(observedControls).toEqual(controls)
      expect(observedLocations.sort()).toEqual(expectedLocations.sort())
      expect(new Set(probes).size).toBe(2 * scope.locations.length)
      expect(probes.some(path => existsSync(path))).toBe(false)
      expect(privateRoots.size).toBe(1)
      for (const path of privateRoots) expect(existsSync(path)).toBe(false)
    }, 180_000)
  }

  it("keeps overlapping calls separate and waits for a running sibling after failure", async () => {
    const roots: string[] = []
    const completed: string[] = []
    const locations = [{ directory: "src", extension: ".ts" }, { directory: "auth", extension: ".ts", group: "auth" }]
    const run = async ({ cwd, args, timeout }: Invocation) => {
      const target = args.at(-1)
      if (!target) throw new Error("Missing probe")
      if (target.startsWith(join(cwd, "src") + sep)) {
        roots.push(realpathSync(cwd))
        throw new Error("first group failed")
      }
      const result = await runLint({ cwd, timeout, args: ["-e", "require('node:fs').accessSync(process.argv[1])", target] })
      if (result.status === 0) completed.push(realpathSync(cwd))
      throw new Error("sibling finished")
    }
    const calls = [1, 2].map(() => verifyDeprecatedReferences(web, locations, [], run))
    await Promise.all(calls.map(call => expect(call).rejects.toThrow("first group failed")))
    expect(new Set(roots).size).toBe(2)
    expect(completed.sort()).toEqual(roots.sort())
    for (const cwd of roots) expect(existsSync(resolve(cwd, "../.."))).toBe(false)
  })

  it.each([
    [{ number_of_files: 1, diagnostics: [] }, "Incomplete Oxlint target count"],
    [{ number_of_files: 2, diagnostics: [{ filename: "unrequested.ts" }] }, "Unexpected diagnostic path"],
  ] as const)("rejects incomplete or unrelated results for real controls %j", async (report, message) => {
    const run = async () => ({ status: 0, signal: null, stdout: JSON.stringify(report), stderr: "" })
    await expect(verifyDeprecatedReferences(web, [], packages[0].existing, run)).rejects.toThrow(message)
  })

  it("rejects spawn failures, timeouts and excessive output before removing the mirror", async () => {
    const locations = [{ directory: "src", extension: ".ts" }]
    let mirror = ""
    const verify = (script: string, timeout: number) => verifyDeprecatedReferences(web, locations, [], ({ cwd }: Invocation) => {
      mirror = cwd
      return runLint({ cwd, args: ["-e", script], timeout })
    })
    await expect(verify("setInterval(() => {}, 1000)", 100)).rejects.toThrow("Lint timed out")
    expect(existsSync(mirror)).toBe(false)
    await expect(runLint({ cwd: mirror, args: ["--version"], timeout: 5000 })).rejects.toMatchObject({ code: "ENOENT" })
    const overflow = `
      const worker = require("node:child_process").spawn(process.execPath,
        ["-e", "process.stderr.write(Buffer.alloc(4194305)); setTimeout(() => {}, 10000)"],
        { stdio: "inherit" })
      worker.on("exit", () => process.exit(1))
    `
    await expect(verify(overflow, 5000)).rejects.toThrow("4 MiB")
    expect(existsSync(mirror)).toBe(false)
  })
})

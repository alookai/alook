import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  discoverWranglerConfigs,
  inspectWorkerEntryScheduled,
  validateWorkerCronContracts,
} from "./worker-cron-contract"

const root = resolve(import.meta.dirname, "../../..")

function withTempWorkspace(run: (workspace: string) => void): void {
  const dir = mkdtempSync(resolve(tmpdir(), "worker-cron-contract-"))
  try {
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function writeFixture(rootDir: string, relPath: string, content: string): string {
  const full = resolve(rootDir, relPath)
  mkdirSync(resolve(full, ".."), { recursive: true })
  writeFileSync(full, content, "utf8")
  return full
}

describe("repo-wide Worker wrangler triggers.crons ↔ scheduled() contract", () => {
  it("discovers all 10 Workers with zero whitelist and verifies triggers.crons matches scheduled()", () => {
    expect(discoverWranglerConfigs(root)).toEqual([
      "src/api/wrangler.toml",
      "src/email-worker/wrangler.toml",
      "src/page-host/wrangler.jsonc",
      "src/queue-worker/wrangler.toml",
      "src/release-host/wrangler.jsonc",
      "src/web/auth/wrangler.toml",
      "src/web/blog/wrangler.toml",
      "src/web/discord/wrangler.toml",
      "src/web/wrangler.toml",
      "src/ws-do/wrangler.toml",
    ])

    const report = validateWorkerCronContracts(root)
    expect(report.violations).toEqual([])
    const scheduledWorkers = report.workers.filter((worker) => worker.hasScheduled).map((worker) => worker.configPath)
    expect(scheduledWorkers).toEqual(["src/api/wrangler.toml"])
  })

  it("recognizes plain object literals, same-file consts, class entries, as/satisfies, and scheduled: undefined, and fails closed on dynamic factories", () => {
    withTempWorkspace((dir) => {
      const objSatisfies = writeFixture(
        dir,
        "a/index.ts",
        `import openNext from "#open-next-worker"\nexport default { ...openNext, async scheduled() {} } satisfies ExportedHandler\n`,
      )
      expect(inspectWorkerEntryScheduled(objSatisfies)).toEqual({ ok: true, hasScheduled: true })

      const sameFileConst = writeFixture(
        dir,
        "b/index.ts",
        `const handler = { fetch() {} } as const\nexport default handler\n`,
      )
      expect(inspectWorkerEntryScheduled(sameFileConst)).toEqual({ ok: true, hasScheduled: false })

      const classWithScheduled = writeFixture(
        dir,
        "c/index.ts",
        `import { WorkerEntrypoint } from "cloudflare:workers"\nexport default class MyWorker extends WorkerEntrypoint {\n  async fetch() { return new Response("ok") }\n  async scheduled() {}\n}\n`,
      )
      expect(inspectWorkerEntryScheduled(classWithScheduled)).toEqual({ ok: true, hasScheduled: true })

      const classStaticOnly = writeFixture(
        dir,
        "d/index.ts",
        `export default class StaticOnly { static scheduled() {} fetch() {} }\n`,
      )
      expect(inspectWorkerEntryScheduled(classStaticOnly)).toEqual({ ok: true, hasScheduled: false })

      const explicitUndefined = writeFixture(
        dir,
        "e/index.ts",
        `const base = { scheduled() {} }\nexport default { ...base, scheduled: undefined }\n`,
      )
      expect(inspectWorkerEntryScheduled(explicitUndefined)).toEqual({ ok: true, hasScheduled: false })

      const dynamicFactory = writeFixture(
        dir,
        "f/index.ts",
        `import { createWorker } from "./factory"\nexport default createWorker()\n`,
      )
      expect(inspectWorkerEntryScheduled(dynamicFactory)).toMatchObject({ ok: false })

      const opaqueSpreadWithoutScheduled = writeFixture(
        dir,
        "g/index.ts",
        `import openNext from "#open-next-worker"\nexport default { ...openNext, fetch() {} }\n`,
      )
      expect(inspectWorkerEntryScheduled(opaqueSpreadWithoutScheduled)).toMatchObject({ ok: false })

      const noDefault = writeFixture(dir, "h/index.ts", `export function scheduled() {}\n`)
      expect(inspectWorkerEntryScheduled(noDefault)).toMatchObject({ ok: false })
    })
  })

  it("rejects omitted triggers, cron/scheduled mismatches, invalid crons, fail-closed dynamic exports, and broken env overrides", () => {
    withTempWorkspace((dir) => {
      writeFixture(dir, "src/missing-triggers/src/index.ts", `export default { fetch() {} }\n`)
      writeFixture(dir, "src/missing-triggers/wrangler.toml", `name = "w1"\nmain = "src/index.ts"\n`)

      writeFixture(dir, "src/cron-without-scheduled/src/index.ts", `export default { fetch() {} }\n`)
      writeFixture(
        dir,
        "src/cron-without-scheduled/wrangler.jsonc",
        `{\n  // jsonc comment\n  "name": "w2",\n  "main": "src/index.ts",\n  "triggers": { "crons": ["*/5 * * * *"] },\n}\n`,
      )

      writeFixture(dir, "src/scheduled-without-cron/src/index.ts", `export default { fetch() {}, scheduled() {} }\n`)
      writeFixture(dir, "src/scheduled-without-cron/wrangler.toml", `name = "w3"\nmain = "src/index.ts"\n[triggers]\ncrons = []\n`)

      writeFixture(dir, "src/bad-env/src/index.ts", `export default { fetch() {} }\n`)
      writeFixture(
        dir,
        "src/bad-env/wrangler.toml",
        `name = "w4"\nmain = "src/index.ts"\n[triggers]\ncrons = []\n[env.staging.triggers]\ncrons = ["0 * * * *"]\n`,
      )

      writeFixture(dir, "src/valid-staging-disabled/src/index.ts", `export default { fetch() {}, scheduled() {} }\n`)
      writeFixture(
        dir,
        "src/valid-staging-disabled/wrangler.toml",
        `name = "w5"\nmain = "src/index.ts"\n[triggers]\ncrons = ["17 * * * *"]\n[env.staging.triggers]\ncrons = []\n`,
      )

      writeFixture(dir, "src/dynamic-export/src/index.ts", `export default makeWorker()\n`)
      writeFixture(dir, "src/dynamic-export/wrangler.toml", `name = "w6"\nmain = "src/index.ts"\n[triggers]\ncrons = []\n`)

      const report = validateWorkerCronContracts(dir)
      expect(report.workers).toHaveLength(6)
      expect(report.violations).toEqual([
        'src/bad-env/wrangler.toml [env.staging]: worker entry "src/bad-env/src/index.ts" does not export scheduled(), so env.staging.triggers.crons must be [] (found ["0 * * * *"]).',
        'src/cron-without-scheduled/wrangler.jsonc: worker entry "src/cron-without-scheduled/src/index.ts" does not export scheduled(), so top-level triggers.crons must be [] (found ["*/5 * * * *"]).',
        'src/dynamic-export/wrangler.toml: worker entry "src/dynamic-export/src/index.ts": default export must be a plain object literal, same-file const, or class declaration (dynamic factories are rejected fail-closed).',
        "src/missing-triggers/wrangler.toml: missing explicit triggers.crons (declare triggers.crons = [] when no cron is used).",
        'src/scheduled-without-cron/wrangler.toml: worker entry "src/scheduled-without-cron/src/index.ts" exports scheduled(), so top-level triggers.crons must be non-empty.',
      ])
    })
  })
})

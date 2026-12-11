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
  it("discovers all 8 Workers with zero whitelist and verifies triggers.crons matches scheduled()", () => {
    const configs = discoverWranglerConfigs(root)
    expect(configs).toEqual([
      "src/email-worker/wrangler.toml",
      "src/page-host/wrangler.jsonc",
      "src/queue-worker/wrangler.toml",
      "src/web/auth/wrangler.toml",
      "src/web/blog/wrangler.toml",
      "src/web/discord/wrangler.toml",
      "src/web/wrangler.toml",
      "src/ws-do/wrangler.toml",
    ])

    const report = validateWorkerCronContracts(root)
    expect(report.violations).toEqual([])
    const scheduledWorkers = report.workers.filter((worker) => worker.hasScheduled).map((worker) => worker.configPath)
    expect(scheduledWorkers).toEqual(["src/web/wrangler.toml"])
  })

  it("statically detects scheduled() across object literals, spreads, identifiers, re-exports, and WorkerEntrypoint classes", () => {
    withTempWorkspace((dir) => {
      const objSatisfies = writeFixture(
        dir,
        "a/index.ts",
        `import openNext from "#open-next-worker"\nexport default { ...openNext, async scheduled() {} } satisfies ExportedHandler\n`,
      )
      expect(inspectWorkerEntryScheduled(objSatisfies)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      const classEntry = writeFixture(
        dir,
        "b/index.ts",
        `import { WorkerEntrypoint } from "cloudflare:workers"\nexport default class MyWorker extends WorkerEntrypoint {\n  async fetch() { return new Response("ok") }\n  async scheduled() {}\n}\n`,
      )
      expect(inspectWorkerEntryScheduled(classEntry)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      const classStaticOnly = writeFixture(
        dir,
        "c/index.ts",
        `export default class StaticOnly {\n  static scheduled() {}\n  async fetch() { return new Response("ok") }\n}\n`,
      )
      expect(inspectWorkerEntryScheduled(classStaticOnly)).toEqual({ foundDefaultExport: true, hasScheduled: false })

      const classInherited = writeFixture(
        dir,
        "d/index.ts",
        `class Base { scheduled() {} }\nexport default class Child extends Base { fetch() {} }\n`,
      )
      expect(inspectWorkerEntryScheduled(classInherited)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      writeFixture(dir, "e/handler.ts", `export const handler = { scheduled: () => {} }\n`)
      const reExport = writeFixture(dir, "e/index.ts", `export { handler as default } from "./handler"\n`)
      expect(inspectWorkerEntryScheduled(reExport)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      const explicitUndefined = writeFixture(
        dir,
        "f/index.ts",
        `const base = { scheduled() {} }\nexport default { ...base, scheduled: undefined }\n`,
      )
      expect(inspectWorkerEntryScheduled(explicitUndefined)).toEqual({ foundDefaultExport: true, hasScheduled: false })

      const noDefault = writeFixture(dir, "g/index.ts", `export function scheduled() {}\n`)
      expect(inspectWorkerEntryScheduled(noDefault)).toEqual({ foundDefaultExport: false, hasScheduled: false })

      const diamond = writeFixture(
        dir,
        "h/index.ts",
        `const shared = { scheduled() {} }\nconst stripped = { ...shared, scheduled: undefined }\nexport default { ...stripped, ...shared }\n`,
      )
      expect(inspectWorkerEntryScheduled(diamond)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      writeFixture(dir, "i/leaf.ts", `export const handler = { scheduled() {} }\n`)
      writeFixture(dir, "i/barrel.ts", `export * from "./leaf"\n`)
      const barrelEntry = writeFixture(dir, "i/index.ts", `import { handler } from "./barrel"\nexport default handler\n`)
      expect(inspectWorkerEntryScheduled(barrelEntry)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      writeFixture(dir, "j/factory.ts", `export function createWorker() { return { fetch() {}, async scheduled() {} } }\n`)
      const factoryEntry = writeFixture(dir, "j/index.ts", `import { createWorker } from "./factory"\nexport default createWorker()\n`)
      expect(inspectWorkerEntryScheduled(factoryEntry)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      const assigned = writeFixture(
        dir,
        "k/index.ts",
        `export default Object.assign({ fetch() {} }, { scheduled() {} })\n`,
      )
      expect(inspectWorkerEntryScheduled(assigned)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      const ambientDeclare = writeFixture(
        dir,
        "l/index.ts",
        `class Base { scheduled() {} }\nexport default class Child extends Base { declare scheduled: () => void }\n`,
      )
      expect(inspectWorkerEntryScheduled(ambientDeclare)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      const shorthandUndefined = writeFixture(
        dir,
        "m/index.ts",
        `const scheduled = undefined\nexport default { fetch() {}, scheduled }\n`,
      )
      expect(inspectWorkerEntryScheduled(shorthandUndefined)).toEqual({ foundDefaultExport: true, hasScheduled: false })

      const defaultFn = writeFixture(dir, "n/index.ts", `export default function handler() {}\n`)
      expect(inspectWorkerEntryScheduled(defaultFn)).toEqual({ foundDefaultExport: true, hasScheduled: false })

      writeFixture(dir, "o/a.ts", `import b from "./b"\nexport default b\n`)
      writeFixture(dir, "o/b.ts", `import a from "./a"\nexport default a\n`)
      const cyclicCallable = writeFixture(dir, "o/index.ts", `import a from "./a"\nexport default a()\n`)
      expect(inspectWorkerEntryScheduled(cyclicCallable)).toEqual({ foundDefaultExport: true, hasScheduled: false })

      writeFixture(dir, "p/types.ts", `export type handler = { fetch(): void }\n`)
      writeFixture(
        dir,
        "p/source.ts",
        `export type { handler } from "./types"\nexport const handler = { fetch() {}, async scheduled() {} }\n`,
      )
      const typeShadowed = writeFixture(dir, "p/index.ts", `import { handler } from "./source"\nexport default handler\n`)
      expect(inspectWorkerEntryScheduled(typeShadowed)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      const factoryLocalAndArgs = writeFixture(
        dir,
        "q/index.ts",
        [
          `const scheduled = undefined`,
          `function buildLocal() { const scheduled = async () => {}; const out = { fetch() {}, scheduled }; return out }`,
          `function wrap(h: unknown) { return { ...(h as object) } }`,
          `const plain = wrap({ fetch() {} })`,
          `export default wrap(buildLocal())`,
          `void plain`,
        ].join("\n"),
      )
      expect(inspectWorkerEntryScheduled(factoryLocalAndArgs)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      const wrapperArgIsolation = writeFixture(
        dir,
        "r/index.ts",
        [
          `function wrap(h: unknown) { return { ...(h as object) } }`,
          `const withCron = wrap({ fetch() {}, scheduled() {} })`,
          `export default { ...withCron, scheduled: undefined, ...wrap({ fetch() {} }) }`,
        ].join("\n"),
      )
      expect(inspectWorkerEntryScheduled(wrapperArgIsolation)).toEqual({ foundDefaultExport: true, hasScheduled: false })

      writeFixture(dir, "s/fn.ts", `export function handler() {}\n`)
      const reExportNamedFn = writeFixture(dir, "s/index.ts", `export { handler as default } from "./fn"\n`)
      expect(inspectWorkerEntryScheduled(reExportNamedFn)).toEqual({ foundDefaultExport: true, hasScheduled: false })

      const spreadStripVar = writeFixture(
        dir,
        "t/index.ts",
        `const base = { scheduled() {} }\nconst strip = { scheduled: undefined }\nexport default Object.assign({}, base, strip)\n`,
      )
      expect(inspectWorkerEntryScheduled(spreadStripVar)).toEqual({ foundDefaultExport: true, hasScheduled: false })

      writeFixture(dir, "u/a.ts", `export * from "./b"\nexport * from "./c"\n`)
      writeFixture(dir, "u/b.ts", `export * from "./a"\n`)
      writeFixture(dir, "u/c.ts", `export const handler = { fetch() {}, scheduled() {} }\n`)
      const cyclicStarBarrel = writeFixture(dir, "u/index.ts", `import { handler } from "./a"\nexport default handler\n`)
      expect(inspectWorkerEntryScheduled(cyclicStarBarrel)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      writeFixture(dir, "v/base.ts", `export const handler = { fetch() {} }\nexport function makeWorker() { return { fetch() {} } }\n`)
      writeFixture(
        dir,
        "v/local.ts",
        `export * from "./base"\nexport const handler = { fetch() {}, scheduled() {} }\nexport function makeWorker() { return { fetch() {}, scheduled() {} } }\n`,
      )
      const localShadowsStar = writeFixture(dir, "v/index.ts", `import { handler } from "./local"\nexport default handler\n`)
      expect(inspectWorkerEntryScheduled(localShadowsStar)).toEqual({ foundDefaultExport: true, hasScheduled: true })
      const localFnShadowsStar = writeFixture(dir, "v/index-fn.ts", `import { makeWorker } from "./local"\nexport default makeWorker()\n`)
      expect(inspectWorkerEntryScheduled(localFnShadowsStar)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      const lexicalBlockScope = writeFixture(
        dir,
        "w/index.ts",
        [
          `function build(flag: boolean) {`,
          `  const h = { fetch() {} }`,
          `  if (flag) { const h = { fetch() {}, scheduled() {} }; void h }`,
          `  return h`,
          `}`,
          `export default build(true)`,
        ].join("\n"),
      )
      expect(inspectWorkerEntryScheduled(lexicalBlockScope)).toEqual({ foundDefaultExport: true, hasScheduled: false })

      const recursiveCallCycle = writeFixture(
        dir,
        "x/index.ts",
        [
          `function a(flag: boolean) { if (flag) return b(); return { fetch() {}, scheduled() {} } }`,
          `function b() { return a(false) }`,
          `export default { ...a(true), scheduled: undefined, ...b() }`,
        ].join("\n"),
      )
      expect(inspectWorkerEntryScheduled(recursiveCallCycle)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      writeFixture(dir, "y/a.ts", `export { handler } from "./b"\n`)
      writeFixture(dir, "y/b.ts", `export * from "./a"\nexport * from "./c"\n`)
      writeFixture(dir, "y/c.ts", `export const handler = { fetch() {}, scheduled() {} }\n`)
      const reExportCycleBarrel = writeFixture(dir, "y/index.ts", `import { handler } from "./b"\nexport default handler\n`)
      expect(inspectWorkerEntryScheduled(reExportCycleBarrel)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      writeFixture(
        dir,
        "z/overloaded.ts",
        [
          `export function createWorker(a: string): { fetch(): void }`,
          `export function createWorker(): { fetch(): void; scheduled(): void }`,
          `export function createWorker() { return { fetch() {}, async scheduled() {} } }`,
        ].join("\n"),
      )
      const overloadedEntry = writeFixture(
        dir,
        "z/index.ts",
        `import { createWorker } from "./overloaded"\nexport default createWorker()\n`,
      )
      expect(inspectWorkerEntryScheduled(overloadedEntry)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      const declTimeLexical = writeFixture(
        dir,
        "aa/index.ts",
        [
          `function wrap(h: unknown) {`,
          `  const out = { ...(h as object) }`,
          `  { const h = { fetch() {} }; void h; return out }`,
          `}`,
          `export default wrap({ fetch() {}, scheduled() {} })`,
        ].join("\n"),
      )
      expect(inspectWorkerEntryScheduled(declTimeLexical)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      const localCallableShadow = writeFixture(
        dir,
        "ab/index.ts",
        [
          `function make() { return { fetch() {}, scheduled() {} } }`,
          `function build() { const make = () => ({ fetch() {} }); return make() }`,
          `export default build()`,
        ].join("\n"),
      )
      expect(inspectWorkerEntryScheduled(localCallableShadow)).toEqual({ foundDefaultExport: true, hasScheduled: false })

      const partialUndefinedBranch = writeFixture(
        dir,
        "ac/index.ts",
        [
          `function maybeStrip(flag: boolean) { if (flag) return { scheduled: undefined }; return { fetch() {} } }`,
          `export default { fetch() {}, scheduled() {}, ...maybeStrip(true) }`,
        ].join("\n"),
      )
      expect(inspectWorkerEntryScheduled(partialUndefinedBranch)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      const mixinAndDefaultParam = writeFixture(
        dir,
        "ad/index.ts",
        [
          `function create(h = { fetch() {}, scheduled() {} }) { return h }`,
          `export default create()`,
        ].join("\n"),
      )
      expect(inspectWorkerEntryScheduled(mixinAndDefaultParam)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      const exportLocalWithCycle = writeFixture(
        dir,
        "ae/index.ts",
        [
          `function a(flag: boolean) { if (flag) return b(); return { fetch() {}, scheduled() {} } }`,
          `function b() { return a(false) }`,
          `const w = a(true)`,
          `export { w as default }`,
        ].join("\n"),
      )
      expect(inspectWorkerEntryScheduled(exportLocalWithCycle)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      writeFixture(dir, "af/real.ts", `export class Worker { scheduled() {} }\n`)
      writeFixture(dir, "af/barrel.ts", `export default class Worker { fetch() {} }\nexport * from "./real"\n`)
      const defaultDoesNotShadowNamed = writeFixture(
        dir,
        "af/index.ts",
        `import { Worker } from "./barrel"\nexport default Worker\n`,
      )
      expect(inspectWorkerEntryScheduled(defaultDoesNotShadowNamed)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      const hoistedAndSelfRecLocalFn = writeFixture(
        dir,
        "ag/index.ts",
        [
          `function f() { return { fetch() {}, scheduled() {} } }`,
          `function build() {`,
          `  return helper()`,
          `  function helper() { return f(true) }`,
          `  function f(flag: boolean): { fetch(): void } { if (flag) return f(false); return { fetch() {} } }`,
          `}`,
          `export default build()`,
        ].join("\n"),
      )
      expect(inspectWorkerEntryScheduled(hoistedAndSelfRecLocalFn)).toEqual({ foundDefaultExport: true, hasScheduled: false })

      const distinctFrameRecursiveLocal = writeFixture(
        dir,
        "ah/index.ts",
        [
          `function f(h: unknown): object {`,
          `  const out = { ...(h as object), ...f({ fetch() {}, scheduled() {} }) }`,
          `  return out`,
          `}`,
          `export default f({ fetch() {} })`,
        ].join("\n"),
      )
      expect(inspectWorkerEntryScheduled(distinctFrameRecursiveLocal)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      const conditionalAndLogical = writeFixture(
        dir,
        "ai/index.ts",
        `const enabled = Boolean(globalThis)\nexport default { fetch() {}, ...(enabled && { scheduled() {} }) }\n`,
      )
      expect(inspectWorkerEntryScheduled(conditionalAndLogical)).toEqual({ foundDefaultExport: true, hasScheduled: true })

      writeFixture(
        dir,
        "aj/wrap.ts",
        [
          `export function wrapForward(h: { fetch(): void; scheduled?: () => void }) {`,
          `  return { fetch: h.fetch, scheduled: h.scheduled }`,
          `}`,
          `export function wrapConditional(h: { fetch(): void; scheduled?: () => void }) {`,
          `  return { fetch: h.fetch, ...(h.scheduled ? { scheduled: () => h.scheduled?.() } : {}) }`,
          `}`,
          `export function wrapLogical(h: { fetch(): void; scheduled?: () => void }) {`,
          `  return { fetch: h.fetch, ...(typeof h.scheduled === "function" && { scheduled: () => h.scheduled?.() }) }`,
          `}`,
        ].join("\n"),
      )
      const wrapForwardHttp = writeFixture(dir, "aj/http1.ts", `import { wrapForward } from "./wrap"\nexport default wrapForward({ fetch() {} })\n`)
      const wrapForwardCron = writeFixture(dir, "aj/cron1.ts", `import { wrapForward } from "./wrap"\nexport default wrapForward({ fetch() {}, scheduled() {} })\n`)
      const wrapCondHttp = writeFixture(dir, "aj/http2.ts", `import { wrapConditional } from "./wrap"\nexport default wrapConditional({ fetch() {} })\n`)
      const wrapCondCron = writeFixture(dir, "aj/cron2.ts", `import { wrapConditional } from "./wrap"\nexport default wrapConditional({ fetch() {}, scheduled() {} })\n`)
      const wrapLogicHttp = writeFixture(dir, "aj/http3.ts", `import { wrapLogical } from "./wrap"\nexport default wrapLogical({ fetch() {} })\n`)
      const wrapLogicCron = writeFixture(dir, "aj/cron3.ts", `import { wrapLogical } from "./wrap"\nexport default wrapLogical({ fetch() {}, scheduled() {} })\n`)
      expect(inspectWorkerEntryScheduled(wrapForwardHttp)).toEqual({ foundDefaultExport: true, hasScheduled: false })
      expect(inspectWorkerEntryScheduled(wrapForwardCron)).toEqual({ foundDefaultExport: true, hasScheduled: true })
      expect(inspectWorkerEntryScheduled(wrapCondHttp)).toEqual({ foundDefaultExport: true, hasScheduled: false })
      expect(inspectWorkerEntryScheduled(wrapCondCron)).toEqual({ foundDefaultExport: true, hasScheduled: true })
      expect(inspectWorkerEntryScheduled(wrapLogicHttp)).toEqual({ foundDefaultExport: true, hasScheduled: false })
      expect(inspectWorkerEntryScheduled(wrapLogicCron)).toEqual({ foundDefaultExport: true, hasScheduled: true })
    })
  })

  it("rejects omitted triggers, cron/scheduled mismatches, invalid crons, and broken env overrides", () => {
    withTempWorkspace((dir) => {
      writeFixture(dir, "src/missing-triggers/src/index.ts", `export default { fetch() {} }\n`)
      writeFixture(
        dir,
        "src/missing-triggers/wrangler.toml",
        `name = "w1"\nmain = "src/index.ts"\n`,
      )

      writeFixture(dir, "src/cron-without-scheduled/src/index.ts", `export default { fetch() {} }\n`)
      writeFixture(
        dir,
        "src/cron-without-scheduled/wrangler.jsonc",
        `{\n  // comment allowed in jsonc\n  "name": "w2",\n  "main": "src/index.ts",\n  "triggers": { "crons": ["*/5 * * * *"] },\n}\n`,
      )

      writeFixture(dir, "src/scheduled-without-cron/src/index.ts", `export default { fetch() {}, scheduled() {} }\n`)
      writeFixture(
        dir,
        "src/scheduled-without-cron/wrangler.toml",
        `name = "w3"\nmain = "src/index.ts"\n[triggers]\ncrons = []\n`,
      )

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

      writeFixture(dir, "src/blank-cron/src/index.ts", `export default { fetch() {}, scheduled() {} }\n`)
      writeFixture(
        dir,
        "src/blank-cron/wrangler.toml",
        `name = "w6"\nmain = "src/index.ts"\n[triggers]\ncrons = ["   "]\n`,
      )

      writeFixture(dir, "src/env-main-override/src/prod.ts", `export default { fetch() {}, scheduled() {} }\n`)
      writeFixture(dir, "src/env-main-override/src/stage.ts", `export default { fetch() {} }\n`)
      writeFixture(
        dir,
        "src/env-main-override/wrangler.toml",
        [
          `name = "w7"`,
          `main = "src/prod.ts"`,
          `[triggers]`,
          `crons = ["17 * * * *"]`,
          `[env.staging]`,
          `main = "src/stage.ts"`,
          `[env.blank]`,
          `main = ""`,
        ].join("\n"),
      )

      writeFixture(dir, "src/env-main-scheduled/src/prod.ts", `export default { fetch() {} }\n`)
      writeFixture(dir, "src/env-main-scheduled/src/cron.ts", `export default { fetch() {}, scheduled() {} }\n`)
      writeFixture(
        dir,
        "src/env-main-scheduled/wrangler.toml",
        [
          `name = "w8"`,
          `main = "src/prod.ts"`,
          `[triggers]`,
          `crons = []`,
          `[env.cron]`,
          `main = "src/cron.ts"`,
        ].join("\n"),
      )

      const report = validateWorkerCronContracts(dir)
      expect(report.workers).toHaveLength(8)
      expect(report.violations).toEqual([
        'src/bad-env/wrangler.toml [env.staging]: worker entry "src/bad-env/src/index.ts" does not export scheduled(), so env.staging.triggers.crons must be [] (found ["0 * * * *"]).',
        'src/blank-cron/wrangler.toml: triggers.crons contains an invalid non-string or blank entry: "   ".',
        'src/cron-without-scheduled/wrangler.jsonc: worker entry "src/cron-without-scheduled/src/index.ts" does not export scheduled(), so top-level triggers.crons must be [] (found ["*/5 * * * *"]).',
        'src/env-main-override/wrangler.toml [env.blank]: invalid non-empty "main" worker entry path.',
        'src/env-main-override/wrangler.toml [env.staging]: worker entry "src/env-main-override/src/stage.ts" does not export scheduled() but inherits non-empty triggers.crons (["17 * * * *"]).',
        'src/env-main-scheduled/wrangler.toml [env.cron]: worker entry "src/env-main-scheduled/src/cron.ts" exports scheduled() but inherits empty triggers.crons = []; declare env.cron.triggers.crons explicitly.',
        "src/missing-triggers/wrangler.toml: missing explicit triggers.crons (declare triggers.crons = [] when no cron is used).",
        'src/scheduled-without-cron/wrangler.toml: worker entry "src/scheduled-without-cron/src/index.ts" exports scheduled(), so top-level triggers.crons must be non-empty.',
      ])
    })
  })
})

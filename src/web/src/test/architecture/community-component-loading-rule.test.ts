import { resolve } from "node:path"
import { ESLint } from "eslint"
import { version as reactVersion } from "react"
import { describe, expect, it } from "vitest"

const web = resolve(import.meta.dirname, "../../..")
const lint = new ESLint({
  cwd: web,
  overrideConfig: { settings: { react: { version: reactVersion } } },
})
const name = "alook/community-component-loading"
const file = "src/components/community/messages/example.tsx"

async function problems(text: string, filePath = file) {
  const [result] = await lint.lintText(text, { filePath })
  expect(result?.filePath).toBe(resolve(web, filePath))
  expect(result!.messages.filter(message => message.fatal || !message.ruleId)).toEqual([])
  return result!.messages.filter(message => message.ruleId === name).map(({ line, severity }) => [line, severity])
}

describe("community component loading in the Web lint pass", () => {
  it("rejects raw React and Next loaders through renamed and namespace bindings", async () => {
    expect(await problems(`import { lazy as later } from "react"
import load from "next/dynamic"
import * as R from "react"
const ReactAlias = R
const { lazy: wrap } = ReactAlias
const other = R["lazy"]
export const Card = later(getModule)
export const Sheet = load(getModule)`)).toEqual([[1, 2], [2, 2], [5, 2], [6, 2]])
  })

  it("rejects loader re-exports and a local module member rendered as JSX", async () => {
    expect(await problems(`export { lazy as later } from "react"
export { default as load } from "next/dynamic"
async function view() {
  const m = await import("@/lib/panels")
  const Panel = m.Panel
  return <Panel />
}`)).toEqual([[1, 2], [2, 2], [4, 2]])
    expect(await problems(`export type { lazy as Later } from "react"
export { type default as Dynamic } from "next/dynamic"
export { createElement as element } from "react"
async function compute() {
  const m = await import("@/lib/utils")
  const fn = m.compute
  return fn() + m.compute()
}`)).toEqual([])
  })

  it("identifies the bypass beside an approved loader and rejects a shadowed factory", async () => {
    expect(await problems(`import { createPreloadableLazy as define } from "@/lib/preloadable-lazy"
const bundle = () => import("./bundle")
const Good = define(() => bundle().then(m => m.View))
const bad = () => import("./panel").then(m => m.Panel)
function other(define) { return define(() => import("./bypass")) }
async function view() { const { Row } = await import("./row"); return <Row /> }
import("./sheet").then(m => setSheet(() => m.Sheet))`)).toEqual([[4, 2], [5, 2], [6, 2], [7, 2]])
    expect(await problems(`import { createPreloadableLazy } from "@/lib/preloadable-lazy"
const shared = () => import("./bundle")
const Good = createPreloadableLazy(() => shared().then(m => m.View))
shared().then(m => setSheet(() => m.Sheet))`)).toEqual([[2, 2]])
  })

  it("includes manual bootstrap and shared avatar crop, and binds warmups to their exact use", async () => {
    expect(await problems('import("./entry").then(m => setEntry(m.App))', "src/app/c/layout.tsx")).toEqual([[1, 2]])
    expect(await problems('import("@/components/community/crop")', "src/components/avatar/bot-avatar-picker-dialog.tsx")).toEqual([[1, 2]])
    expect(await problems(`async function example() {
  const { Tool: Panel } = await import("@/lib/exports")
  return <Panel/>
}
import("@/lib/widgets").then(module => store(() => module.Widget))`)).toEqual([[2, 2], [5, 2]])
    expect(await problems(`import { createElement as element, useState } from "react"
const [View, update] = useState()
import("@/lib/panels").then(m => update(m.View))
async function render() {
  const { Row } = await import("@/lib/row")
  return element(Row)
}`)).toEqual([[3, 2], [5, 2]])
    const warm = 'void import("../community-me-routes-bundle").catch(() => undefined)'
    expect(await problems(warm, "src/components/community/shell/rail/server-rail.tsx")).toEqual([])
    expect(await problems(warm)).toEqual([[1, 2]])
    expect(await problems('import("../community-me-routes-bundle").then(m => m.Route)', "src/components/community/shell/rail/server-rail.tsx")).toEqual([[1, 2]])
  })

  it("permits unrelated methods, type imports, real factory aliases and data utilities", async () => {
    expect(await problems(`import { createPreloadableLazy as make } from "@/lib/preloadable-lazy"
import type { ComponentType } from "react"
const Card = make(() => import("./card").then(m => m.Card))
const format = async () => (await import("@/lib/community/media/mobile-share-image")).copyMobileShareImage
async function read() {
  const { format: local } = await import("./format")
  return local(1)
}
import("./numbers").then(m => m.calculate())
const tools = { lazy: () => null }
tools.lazy()
type Module = typeof import("./view")`)).toEqual([])
    expect(await problems(`import("./live-events").then(mod => {
  active = mod
  dispatch(mod, event)
})`, "src/lib/community/ws/registry.ts")).toEqual([])
    expect(await problems('import { lazy } from "react"', "src/app/pricing/pricing-client.tsx")).toEqual([])
  })
})

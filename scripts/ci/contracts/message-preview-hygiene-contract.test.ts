import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { scanMessagePreviewHygiene } from "./message-preview-hygiene-contract"

const root = resolve(import.meta.dirname, "../../..")

describe("message preview hygiene AST contract", () => {
  it("enforces zero-zod preview core and zero ad-hoc preview strippers across the repo with 0 allowlist", () => {
    const report = scanMessagePreviewHygiene(root)
    expect(report.scannedFiles).toBeGreaterThan(0)
    expect(report.checkedZeroZodEntries).toEqual([
      "src/shared/src/lib/message-preview-core.ts",
      "src/shared/src/lib/message-preview-fast.ts",
      "src/shared/src/lib/plain-message-preview.ts",
      "src/shared/src/lib/notification-preview.ts",
      "src/shared/src/lib/katex-preview.ts",
    ])
    expect(report.checkedZeroRemarkEntries).toEqual([
      "src/shared/src/community/forward.ts",
      "src/shared/src/lib/plain-message-preview.ts",
    ])
    expect(report.violations).toEqual([])
  })

  it("allows canonical shared preview usage and type-only imports in zero-zod preview core", () => {
    const report = scanMessagePreviewHygiene(
      root,
      {
        "src/shared/src/lib/message-preview-core.ts": `
          import type { z } from "zod"
          import { helper } from "./helper"
          export type SchemaType = z.ZodTypeAny
          export const format = () => helper()
        `,
        "src/shared/src/lib/helper.ts": `
          export const helper = () => "clean"
        `,
        "src/web/src/components/community/example-card.tsx": `
          import { messagePreviewText, messagePreviewCoreText } from "@alook/shared"
          export function formatPreview(msg: { content: string; attachments?: unknown[] }) {
            return messagePreviewText(msg) || messagePreviewCoreText({ content: "fallback" })
          }
        `,
      },
      ["src/shared/src/lib/message-preview-core.ts"],
      [],
    )
    expect(report.violations).toEqual([])
  })

  it("catches transitive zod value imports inside zero-zod preview core modules", () => {
    const report = scanMessagePreviewHygiene(
      root,
      {
        "src/shared/src/lib/message-preview-core.ts": `
          import { leaky } from "./intermediate"
          export const run = () => leaky()
        `,
        "src/shared/src/lib/intermediate.ts": `
          import { z } from "zod"
          export const leaky = () => z.string()
        `,
      },
      ["src/shared/src/lib/message-preview-core.ts"],
      [],
    )
    expect(report.violations).toHaveLength(1)
    expect(report.violations[0]?.rule).toBe("zero-zod-preview-core")
    expect(report.violations[0]?.file).toBe("src/shared/src/lib/intermediate.ts")
  })

  it("catches transitive remark/unified imports inside SDK/SW-safe preview surfaces", () => {
    const report = scanMessagePreviewHygiene(
      root,
      {
        "src/shared/src/community/forward.ts": `
          import { helper } from "../lib/plain-message-preview"
          export const run = () => helper()
        `,
        "src/shared/src/lib/plain-message-preview.ts": `
          import remarkParse from "remark-parse"
          export const helper = () => String(remarkParse)
        `,
      },
      [],
      ["src/shared/src/community/forward.ts"],
    )
    expect(report.violations).toHaveLength(1)
    expect(report.violations[0]?.rule).toBe("zero-remark-preview-surface")
    expect(report.violations[0]?.file).toBe("src/shared/src/lib/plain-message-preview.ts")
  })

  it("catches direct replaceInlineQuotesForPreview usage outside src/shared/src/lib/", () => {
    const report = scanMessagePreviewHygiene(
      root,
      {
        "src/web/src/lib/leaky-task.ts": `
          import { replaceInlineQuotesForPreview } from "@alook/shared"
          export function formatTaskPreview(raw: string) {
            return replaceInlineQuotesForPreview(raw)
          }
        `,
      },
      [],
    )
    expect(report.violations.map((v) => v.rule)).toEqual([
      "no-direct-inline-quote-preview",
      "no-direct-inline-quote-preview",
    ])
  })

  it("catches ad-hoc markdown/discriminator regex strippers and raw .content collapse/slice leaks", () => {
    const report = scanMessagePreviewHygiene(
      root,
      {
        "src/web/src/lib/bad-preview.ts": `
          export function summarizePreview(msg: { content: string }) {
            return msg.content.replace(/\\s+/g, " ").replace(/\\[([^\\]]+)\\]\\([^)]+\\)/g, "$1").slice(0, 72)
          }
        `,
        "src/web/src/components/community/bad-card.tsx": `
          export function Card({ item }: { item: { content: string } }) {
            return item.content.replace(/\\s+/gu, " ").trim()
          }
        `,
      },
      [],
    )
    expect(report.violations.map((v) => v.rule)).toEqual([
      "no-raw-content-preview-slice",
      "no-raw-content-preview-slice",
      "no-adhoc-preview-stripper",
      "no-raw-content-preview-slice",
    ])
  })

  it("catches messagePreviewText({ content }) calls that drop attachments", () => {
    const report = scanMessagePreviewHygiene(
      root,
      {
        "src/web/src/components/community/bad-pinned.tsx": `
          import { messagePreviewText } from "@alook/shared"
          export function pinnedPreview(message: { content?: string; attachments?: unknown[] }) {
            const count = message.attachments?.length ?? 0
            const first = messagePreviewText(message.content?.trim() ? { content: message.content } : message)
            const second = messagePreviewText({ content: message.content })
            return count > 0 ? first : second
          }
        `,
      },
      [],
    )
    expect(report.violations.map((v) => v.rule)).toEqual([
      "no-preview-drop-attachments",
      "no-preview-drop-attachments",
    ])
  })
})

import { createRequire } from "node:module"
import { describe, it, expect, vi } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html?: string, options?: { url?: string }) => {
    window: { document: Document; close(): void }
  }
}

vi.mock("@/lib/api/client", () => ({ toastApiError: vi.fn() }))
import { AddMemberRow, type AddableCandidate } from "./add-members-dialog"

const candidate: AddableCandidate = { userId: "u_1", name: "Alice", avatar: "A" }
function withRow(adding: boolean, check: (document: Document) => void) {
  const dom = new JSDOM(renderToStaticMarkup(createElement(AddMemberRow, { candidate, adding, onAdd: () => {} })))
  try { check(dom.window.document) } finally { dom.window.close() }
}

describe("AddMemberRow server output", () => {
  it("disables the action and shows a spinner with Adding… while adding", () => {
    withRow(true, document => {
      const button = document.querySelector<HTMLButtonElement>("button")!
      expect(button.disabled).toBe(true)
      expect(button.getAttribute("aria-busy")).toBe("true")
      expect(button.textContent).toBe("Adding…")
      expect(button.querySelector('[data-slot="spinner"]')).not.toBeNull()
    })
  })
  it("offers the enabled Add action while idle", () => {
    withRow(false, document => {
      const button = document.querySelector<HTMLButtonElement>("button")!
      expect(button.disabled).toBe(false)
      expect(button.textContent).toBe("Add")
    })
  })
  it("renders the candidate display name", () => {
    withRow(false, document => { expect(document.body.textContent).toContain("Alice") })
  })
  it("disables Add and renders an inline muted reason when candidate is restricted", () => {
    const dom = new JSDOM(renderToStaticMarkup(createElement(AddMemberRow, {
      candidate: { ...candidate, name: "HelperBot", disabledReason: "Owner not in channel" },
      adding: false,
      onAdd: () => {},
    })))
    try {
      const button = dom.window.document.querySelector<HTMLButtonElement>("button")!
      expect(button.disabled).toBe(true)
      expect(dom.window.document.body.textContent).toContain("HelperBot")
      expect(dom.window.document.body.textContent).toContain("Owner not in channel")
      const row = dom.window.document.querySelector('[data-slot="people-picker-row"]')!
      expect(row.getAttribute("data-disabled")).toBe("true")
    } finally {
      dom.window.close()
    }
  })
})

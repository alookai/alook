import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { Editor } from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import { afterEach, describe, expect, it } from "vitest"

const webSrcRoot = resolve(import.meta.dirname, "../../../..")

afterEach(() => {
  document.querySelectorAll("style[data-tiptap-style]").forEach((node) => node.remove())
})

describe("TipTap static CSS contract", () => {
  it("never injects or removes <style data-tiptap-style> on mount/unmount when injectCSS is false", () => {
    expect(document.querySelectorAll("style[data-tiptap-style]")).toHaveLength(0)

    const host = document.createElement("div")
    document.body.appendChild(host)
    const editor = new Editor({
      element: host,
      injectCSS: false,
      extensions: [StarterKit],
      content: "<p>hello</p>",
    })

    try {
      expect(document.querySelectorAll("style[data-tiptap-style]")).toHaveLength(0)
      editor.unmount()
      expect(document.querySelectorAll("style[data-tiptap-style]")).toHaveLength(0)
    } finally {
      editor.destroy()
      host.remove()
    }
  })

  it("passes injectCSS: false in all production useEditor calls and provides static ProseMirror CSS in community-globals.css", () => {
    const composerSource = readFileSync(
      resolve(webSrcRoot, "components/community/messages/composer/use-composer-controller.ts"),
      "utf8",
    )
    const docEditorSource = readFileSync(
      resolve(webSrcRoot, "hooks/community/use-alook-doc-editor.ts"),
      "utf8",
    )
    const communityGlobalsCss = readFileSync(resolve(webSrcRoot, "app/community-globals.css"), "utf8")

    expect(composerSource).toMatch(/useEditor\(\{[\s\S]*?injectCSS:\s*false/)
    expect(docEditorSource).toMatch(/useEditor\(\{[\s\S]*?injectCSS:\s*false/)

    expect(communityGlobalsCss).toContain(".ProseMirror {")
    expect(communityGlobalsCss).toContain("img.ProseMirror-separator")
    expect(communityGlobalsCss).toContain(".ProseMirror-gapcursor:after")
    expect(communityGlobalsCss).toContain("@keyframes ProseMirror-cursor-blink")
    expect(communityGlobalsCss).toContain(".ProseMirror-hideselection *::selection")
    expect(communityGlobalsCss).toContain(".ProseMirror-focused .ProseMirror-gapcursor")
  })
})

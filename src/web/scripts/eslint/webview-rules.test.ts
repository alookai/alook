import { afterAll, describe, it } from "vitest"
import { RuleTester } from "eslint"
import { noRawClipboardOrShare, webviewEditableSize, webviewPlatformApi } from "./webview-rules.mjs"

RuleTester.describe = describe
RuleTester.it = it
;(RuleTester as typeof RuleTester & { afterAll?: typeof afterAll }).afterAll = afterAll

const ruleTester = new RuleTester({
  languageOptions: {
    ecmaVersion: 2022,
    sourceType: "module",
    parserOptions: {
      ecmaFeatures: { jsx: true },
    },
  },
})

describe("ESLint WebView rules", () => {
  ruleTester.run("webview-editable-size", webviewEditableSize as never, {
      valid: [
        `<Input className="text-sm pointer-coarse:text-[max(16px,1rem)]" />`,
        `<Textarea style={{ fontSize: "16px" }} />`,
        `<input type="checkbox" className="text-[12px]" />`,
        `<input readOnly className="text-[12px]" />`,
        `<Input readOnly={true} style={{ fontSize: 13 }} />`,
        `<div style={{ fontSize: 12 }} className="text-[11px]" />`,
      ],
      invalid: [
        {
          code: `<Input style={{ fontSize: 14 }} />`,
          errors: [{ message: /Avoid inline fontSize below 16px/ }],
        },
        {
          code: `<Textarea style={{ fontSize: "13px" }} />`,
          errors: [{ message: /Avoid inline fontSize below 16px/ }],
        },
        {
          code: `<input style={{ fontSize: "0.875rem" }} />`,
          errors: [{ message: /Avoid inline fontSize below 16px/ }],
        },
        {
          code: `<Input className="!text-xs h-8" />`,
          errors: [{ message: /Avoid forced sub-16px class "!text-xs"/ }],
        },
        {
          code: `<AutoResizeTextarea className="text-[14px]" />`,
          errors: [{ message: /Avoid forced sub-16px class "text-\[14px\]"/ }],
        },
        {
          code: `<textarea className="md:!text-sm" />`,
          errors: [{ message: /Avoid forced sub-16px class "md:!text-sm"/ }],
        },
      ],
    })

  ruleTester.run("webview-platform-api", webviewPlatformApi as never, {
      valid: [
        `import { copyTextToClipboard } from "@/lib/clipboard"; async function f() { await copyTextToClipboard("hi") }`,
        `async function f() { try { await navigator.clipboard.writeText("hi") } catch {} }`,
        `function f(alert) { alert("shadowed") }`,
        `function f(Notification) { return new Notification("shadowed") }`,
      ],
      invalid: [
        {
          code: `function f() { void navigator.clipboard?.writeText("hi") }`,
          errors: [{ message: /copyTextToClipboard/ }],
        },
        {
          code: `function f() { void navigator.clipboard.writeText("hi") }`,
          errors: [{ message: /copyTextToClipboard/ }],
        },
        {
          code: `function f() { navigator.clipboard?.writeText("hi") }`,
          errors: [{ message: /copyTextToClipboard/ }],
        },
        {
          code: `function f() { alert("blocked") }`,
          errors: [{ message: /blocking browser dialog alert\(\)/ }],
        },
        {
          code: `function f() { window.confirm("sure?") }`,
          errors: [{ message: /Do not call window\.confirm\(\)/ }],
        },
        {
          code: `function f() { globalThis.prompt("name?") }`,
          errors: [{ message: /Do not call globalThis\.prompt\(\)/ }],
        },
        {
          code: `function f() { window.print() }`,
          errors: [{ message: /Do not call window\.print\(\)/ }],
        },
        {
          code: `function f() { return new Notification("hi") }`,
          errors: [{ message: /browser Notification/ }],
        },
        {
          code: `function f() { return new window.Notification("hi") }`,
          errors: [{ message: /browser Notification/ }],
        },
      ],
    })

  ruleTester.run("no-raw-clipboard-or-share", noRawClipboardOrShare as never, {
    valid: [
      `import { copyTextToClipboard, copyRichTextToClipboard } from "@/lib/clipboard";
       async function f() {
         await copyTextToClipboard("hi")
         await copyRichTextToClipboard({ html: "<b/>", plainText: "hi" })
       }`,
      `import { shareOutText } from "@/lib/transfer"; async function f() { await shareOutText({ text: "hi" }) }`,
      `function f(navigator) { return navigator.clipboard }`,
      `function f(navigator) { return navigator.share({ text: "hi" }) }`,
    ],
    invalid: [
      {
        code: `async function f() { await navigator.clipboard.writeText("hi") }`,
        errors: [{ message: /Do not access navigator\.clipboard directly/ }],
      },
      {
        code: `async function f() { await navigator.clipboard.write([]) }`,
        errors: [{ message: /Do not access navigator\.clipboard directly/ }],
      },
      {
        code: `async function f() { await window.navigator.clipboard.readText() }`,
        errors: [{ message: /Do not access navigator\.clipboard directly/ }],
      },
      {
        code: `async function f() { await navigator.share({ url: "https://alook.ai" }) }`,
        errors: [{ message: /Do not access navigator\.share directly/ }],
      },
      {
        code: `function f() { return typeof globalThis.navigator.share === "function" }`,
        errors: [{ message: /Do not access navigator\.share directly/ }],
      },
    ],
  })
})

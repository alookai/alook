import React from "react"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { render } from "@/test/react-dom-harness"
import { Input } from "./input"
import { Textarea } from "./textarea"
import { AutoResizeTextarea } from "./auto-resize-textarea"
import { InputOTP, InputOTPGroup, InputOTPSlot } from "./input-otp"

const webSrcRoot = resolve(import.meta.dirname, "../..")

describe("touch coarse-pointer 16px editable font floor (0 Desktop delta)", () => {
  it("applies pointer-coarse floor to Input default variant while preserving Desktop sm:text-sm and frameless titles", () => {
    const { container } = render(
      <div>
        <Input aria-label="Email" className="h-11 px-4" />
        <Input aria-label="Compact search" className="text-sm" />
        <Input aria-label="Channel title" variant="frameless" className="text-2xl font-semibold" />
      </div>,
    )

    const [email, compactSearch, framelessTitle] = Array.from(container.querySelectorAll("input"))
    expect(email).toHaveClass("text-base", "sm:text-sm", "pointer-coarse:text-[max(16px,1rem)]")
    expect(compactSearch).toHaveClass("text-sm", "sm:text-sm", "pointer-coarse:text-[max(16px,1rem)]")
    expect(framelessTitle).toHaveClass("text-2xl")
    expect(framelessTitle).not.toHaveClass("pointer-coarse:text-[max(16px,1rem)]")
  })

  it("applies pointer-coarse floor to Textarea and AutoResizeTextarea without altering Desktop text classes", () => {
    const { container } = render(
      <div>
        <Textarea aria-label="Bio" />
        <AutoResizeTextarea aria-label="Server description" className="text-sm leading-6" />
      </div>,
    )

    const [textarea, autoResize] = Array.from(container.querySelectorAll("textarea"))
    expect(textarea).toHaveClass("text-base", "sm:text-sm", "pointer-coarse:text-[max(16px,1rem)]")
    expect(autoResize).toHaveClass("text-sm", "pointer-coarse:text-[max(16px,1rem)]")
  })

  it("applies pointer-coarse floor to InputOTP inner input without altering InputOTPSlot layout", () => {
    const { container } = render(
      <InputOTP maxLength={6} aria-label="Verification code">
        <InputOTPGroup>
          <InputOTPSlot index={0} />
          <InputOTPSlot index={1} />
        </InputOTPGroup>
      </InputOTP>,
    )

    const otpInput = container.querySelector<HTMLInputElement>("input[data-input-otp]")
    expect(otpInput).not.toBeNull()
    expect(otpInput).toHaveClass("pointer-coarse:text-[max(16px,1rem)]")

    const slots = Array.from(container.querySelectorAll('[data-slot="input-otp-slot"]'))
    expect(slots).toHaveLength(2)
    expect(slots[0]).toHaveClass("text-sm")
    expect(slots[0]).not.toHaveClass("pointer-coarse:text-[max(16px,1rem)]")
  })

  it("scopes coarse-pointer 16px floor in Composer and Docs CSS strictly to @media (pointer: coarse) editable selectors", () => {
    const communityCss = readFileSync(resolve(webSrcRoot, "app/community-globals.css"), "utf8")
    expect(communityCss).toMatch(
      /@media\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?\.chat-composer\s+\.tiptap[\s\S]*?\.chat-composer\s+\.tiptap\s+p[\s\S]*?\.chat-placeholder-overlay[\s\S]*?font-size:\s*max\(16px,\s*1rem\)/,
    )

    const docEditorialCss = readFileSync(
      resolve(webSrcRoot, "components/community/pages/alook-doc-editorial.module.css"),
      "utf8",
    )
    expect(docEditorialCss).toMatch(
      /@media\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?\.prose\s+:global\(\.ProseMirror\[contenteditable="true"\]\)[\s\S]*?font-size:\s*max\(16px,\s*1rem\)/,
    )
  })
})

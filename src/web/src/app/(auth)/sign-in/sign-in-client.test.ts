import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

import { SignInEmailField, SignInSteps } from "./sign-in-fields"
import { SignInOtpField } from "./sign-in-otp-field"
import stepsStyles from "./sign-in-steps.module.css"

describe("sign-in field errors and focus policy", () => {
  it("renders an email error once after its input, hides the visual label for screen readers, and omits initial autofocus", () => {
    const html = renderToStaticMarkup(createElement(SignInEmailField, {
      email: "person@example.com",
      error: "Failed to send code",
      onChange: vi.fn(),
    }))

    expect(html.match(/Failed to send code/g)).toHaveLength(1)
    expect(html.indexOf('id="email"')).toBeLessThan(html.indexOf('id="sign-in-email-error"'))
    expect(html).toContain('aria-invalid="true"')
    expect(html).toContain('aria-describedby="sign-in-email-error"')
    expect(html).toContain("sr-only")
    expect(html.toLowerCase()).not.toContain("autofocus")
  })

  it("renders an OTP error once after the six slots and links the OTP input to it", () => {
    const html = renderToStaticMarkup(createElement(SignInOtpField, {
      code: "",
      error: "Invalid OTP",
      loading: false,
      onChange: vi.fn(),
    }))

    expect(html.match(/data-slot="input-otp-slot"/g)).toHaveLength(6)
    expect(html.match(/Invalid OTP/g)).toHaveLength(1)
    expect(html.lastIndexOf('data-slot="input-otp-slot"')).toBeLessThan(
      html.indexOf('id="sign-in-otp-error"'),
    )
    expect(html).toContain('aria-label="Verification code"')
    expect(html).toContain('aria-invalid="true"')
    expect(html).toContain('aria-describedby="sign-in-otp-error"')
    expect(html).toContain('data-slot="sign-in-otp-field"')
    expect(html).toMatch(/class="[^"]*mx-auto[^"]*w-fit![^"]*items-center[^"]*"/)
    expect(html).toContain("w-full text-center")
    expect(html).toContain("text-center")
  })

  it("does not reserve or link an alert when a field has no error", () => {
    const email = renderToStaticMarkup(createElement(SignInEmailField, {
      email: "",
      onChange: vi.fn(),
    }))
    const otp = renderToStaticMarkup(createElement(SignInOtpField, {
      code: "",
      loading: false,
      onChange: vi.fn(),
    }))

    expect(email).not.toContain('role="alert"')
    expect(email).not.toContain("aria-describedby")
    expect(otp).not.toContain('role="alert"')
    expect(otp).not.toContain("aria-describedby")
  })

  it("hides inter-step arrows inside narrow containers and prevents label shrinkage collisions", () => {
    const html = renderToStaticMarkup(createElement(SignInSteps))

    expect(html).toContain(`class="${stepsStyles.root}"`)
    expect(html).toContain(stepsStyles.list)
    expect(html).toContain(`aria-hidden="true" class="${stepsStyles.arrow}`)
    expect(html).toContain(`class="${stepsStyles.step}"`)
    expect(html).not.toContain("min-w-0")
    expect(html).toContain("Create room")
    expect(html).toContain("Connect AI")
    expect(html).toContain("Invite &amp; chat")
  })
})

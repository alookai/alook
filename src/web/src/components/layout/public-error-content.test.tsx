import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: React.ComponentProps<"a">) => (
    <a data-next-link="true" href={href} {...props}>{children}</a>
  ),
}))
vi.mock("@/components/brand/typewriter-visual", () => ({
  TypewriterVisual: ({ paper }: { paper: React.ReactNode }) => <div>{paper}</div>,
}))

import { ErrorContent } from "./error-content"
import { NotFoundContent } from "./not-found-content"

describe("shared public error presentation", () => {
  it.each([
    ["error", <ErrorContent key="error" reset={() => {}} />, "Something went wrong"],
    ["not found", <NotFoundContent key="not-found" />, "Undeliverable — page not found"],
  ])("keeps the main %s home transition inside Next", (_label, component, copy) => {
    const html = renderToStaticMarkup(component)
    expect(html).toContain(copy)
    expect(html).toContain('data-next-link="true" href="/"')
  })

  it.each([
    ["error", <ErrorContent key="error-hard" reset={() => {}} hardHomeNavigation />],
    ["not found", <NotFoundContent key="not-found-hard" hardHomeNavigation />],
  ])("uses a hard home transition for the Blog %s wrapper", (_label, component) => {
    const html = renderToStaticMarkup(component)
    expect(html).toContain('<a href="/"')
    expect(html).not.toContain("data-next-link")
  })

  it.each([
    ["error", <ErrorContent key="error-c" reset={() => {}} homeHref="/c/me" />],
    ["not found", <NotFoundContent key="not-found-c" homeHref="/c/me" />],
  ])("honors explicit /c/me homeHref for community %s boundaries", (_label, component) => {
    const html = renderToStaticMarkup(component)
    expect(html).toContain('data-next-link="true" href="/c/me"')
  })

  it.each([
    ["error", <ErrorContent key="error-theme" reset={() => {}} />],
    ["not found", <NotFoundContent key="not-found-theme" />],
  ])("uses theme-adaptive --tn-text and --tn-line tokens on %s paper", (_label, component) => {
    const html = renderToStaticMarkup(component)
    expect(html).toContain("var(--tn-text, #1f1a15)")
    expect(html).toContain("var(--tn-line, oklch(0.15 0.01 55 / 10%))")
    expect(html).not.toContain("--tn-ink")
  })
})

import { afterEach, describe, expect, it, vi } from "vitest"
import {
  expectClosedAdvancedDetails,
  expectEmbedModeHiddenChrome,
  expectSingleRowTablists,
  expectToolJsonLd,
  resetToolDomTestState,
} from "@/test/tool-dom-test-helpers"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { CODEX_FAQS } from "@/lib/tools/codex-config-guide"
import { DEFAULT_CODEX_CONFIG, encodeCodexConfigToHash } from "@/lib/tools/codex-config-builder"
import CodexConfigGeneratorPage, { metadata } from "./page"

afterEach(resetToolDomTestState)

describe("CodexConfigGeneratorPage", () => {
  it("exports exact TDH metadata and clean self-URL canonical", () => {
    expect(metadata.title).toEqual({ absolute: "Codex CLI config.toml Generator & Validator — Alook" })
    expect(String(metadata.description).length).toBe(157)
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/tools/codex-config-generator")
  })

  it("renders stamp, single-row tablists, guided steps, Project Repo stripping, Validate & Auto-Fix, Precedence & -c, 6 FAQs, and 3 JSON-LD schemas", () => {
    const { container } = render(<CodexConfigGeneratorPage />)

    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1)
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Codex CLI config.toml generator & validator")
    expect(container.querySelector('[data-slot="tool-local-free-stamp"]')).toHaveTextContent("100% LOCAL & FREE")
    expect(container.querySelector(".uppercase")).toBeNull()

    const fullText = container.textContent ?? ""
    expect(fullText).toContain("OpenAI Codex CLI")
    expect(fullText).toContain("sandbox_mode")
    expect(fullText).not.toMatch(/Tier\s*[012]|Paul Graham|decision cards|Alook Pages|~\$/i)

    expectSingleRowTablists()
    expectClosedAdvancedDetails(container)

    fireEvent.click(screen.getByRole("button", { name: /OpenRouter \/ Gateway/i }))
    expect(screen.getByTestId("codex-output-preview").textContent).toContain("[model_providers.openrouter]")
    expect(screen.getByTestId("codex-output-preview").textContent).toContain('wire_api = "responses"')

    fireEvent.click(screen.getByRole("tab", { name: "Project Repo" }))
    expect(screen.getByTestId("codex-output-path")).toHaveTextContent(".codex/config.toml")
    expect(screen.getByTestId("codex-project-guard-note")).toHaveTextContent("Auto-stripped: model_provider, [model_providers.*]")
    expect(screen.getByTestId("codex-output-preview").textContent).not.toContain("model_provider")

    fireEvent.click(screen.getByRole("tab", { name: "Validate & Fix" }))
    expect(screen.getByTestId("audit-diagnostics").querySelectorAll("li").length).toBeGreaterThanOrEqual(6)
    fireEvent.click(screen.getByTestId("codex-autofix-btn"))
    expect(screen.getByTestId("codex-split-profile-card")).toHaveTextContent("$CODEX_HOME/review.config.toml")

    fireEvent.click(screen.getByRole("tab", { name: "Precedence & -c" }))
    expect(screen.getByTestId("codex-precedence-list").querySelectorAll("li")).toHaveLength(7)
    fireEvent.change(screen.getByLabelText(/Optional --profile/i), { target: { value: "ci-check" } })
    expect(screen.getByTestId("codex-cli-preview").textContent).toContain("--profile ci-check")
    expect(screen.getByTestId("codex-cli-preview").textContent).toContain("-c sandbox_mode=")

    for (const faq of CODEX_FAQS) expect(screen.getByText(faq.question)).toBeInTheDocument()
    const exploreRow = screen.getByText(/Explore more tools/i).parentElement
    expect(exploreRow?.textContent).not.toContain("·")

    expectToolJsonLd(container, { faqQuestions: CODEX_FAQS })
  })

  it("shows a soft /download hook after copying output and hides it on dismiss or ?embed=1", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async () => {} },
      configurable: true,
    })
    const { unmount } = render(<CodexConfigGeneratorPage />)
    expect(screen.queryByTestId("tool-copy-download-hook")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: /^Copy$/ }))
    const hook = await waitFor(() => screen.getByTestId("tool-copy-download-hook"))
    expect(hook.querySelector('a[href="/download"]')).not.toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(screen.queryByTestId("tool-copy-download-hook")).toBeNull()
    unmount()

    window.history.replaceState({}, "", "/tools/codex-config-generator?embed=1")
    render(<CodexConfigGeneratorPage />)
    fireEvent.click(screen.getByRole("button", { name: /^Copy$/ }))
    await waitFor(() => expect(screen.getByRole("button", { name: /Copied/ })).toBeInTheDocument())
    expect(screen.queryByTestId("tool-copy-download-hook")).toBeNull()
  })

  it("hides site chrome and CTA in ?embed=1 mode while showing attribution link", () => {
    window.history.replaceState({}, "", "/tools/codex-config-generator?embed=1")
    const { container } = render(<CodexConfigGeneratorPage />)
    expectEmbedModeHiddenChrome(container, {
      hiddenText: /Connect Codex on Alook/i,
      attributionName: /Powered by Alook Codex Config Generator/i,
      attributionHref: "https://alook.ai/tools/codex-config-generator",
    })
  })

  it("reveals custom provider fields when toggling the custom model_providers checkbox", () => {
    render(<CodexConfigGeneratorPage />)
    fireEvent.click(screen.getByText(/Customize model, tools & provider/i))
    const checkbox = screen.getByRole("checkbox", { name: /Custom/i })
    fireEvent.click(checkbox)
    expect(screen.getByLabelText("Provider ID")).toBeInTheDocument()
  })

  it("supports preset reset, provider inputs, validation controls, profile copy, and CLI override", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })

    render(<CodexConfigGeneratorPage />)

    // Project Repo without custom provider shows guard note with zero stripped keys
    fireEvent.click(screen.getByRole("tab", { name: "Project Repo" }))
    expect(screen.getByTestId("codex-project-guard-note")).not.toHaveTextContent("Auto-stripped")

    // Preset reset & model/history/provider inputs
    fireEvent.click(screen.getByRole("button", { name: /OpenRouter \/ Gateway/i }))
    fireEvent.click(screen.getByRole("button", { name: /Reset/i }))
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "gpt-5.3-codex" } })
    fireEvent.click(screen.getByRole("checkbox", { name: /Save/i }))
    fireEvent.click(screen.getByRole("checkbox", { name: /Custom/i }))
    fireEvent.change(screen.getByLabelText("Provider ID"), { target: { value: "my-proxy" } })
    fireEvent.change(screen.getByLabelText("env_key (no plaintext key)"), { target: { value: "MY_PROXY_KEY" } })
    fireEvent.change(screen.getByLabelText("base_url (Responses API endpoint)"), {
      target: { value: "https://proxy.example/v1" },
    })
    const preview = screen.getByTestId("codex-output-preview").textContent ?? ""
    expect(preview).toContain("gpt-5.3-codex")
    expect(preview).toContain("my-proxy")
    expect(preview).toContain("MY_PROXY_KEY")

    // Validate & Fix: load clean builder TOML first (no auto-fix needed), clear, then load & auto-fix sample
    fireEvent.click(screen.getByRole("tab", { name: "Validate & Fix" }))
    const tomlInput = screen.getByLabelText("Existing Codex config.toml") as HTMLTextAreaElement
    fireEvent.click(screen.getByRole("button", { name: "Use builder TOML" }))
    expect(tomlInput.value).toContain("gpt-5.3-codex")
    expect(screen.queryByTestId("codex-autofix-btn")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: /^Clear$/i }))
    expect(tomlInput.value).toBe("")
    fireEvent.click(screen.getByTestId("codex-validate-examples"))
    const examples = await screen.findAllByRole("menuitem")
    fireEvent.click(examples[0])
    fireEvent.click(screen.getByTestId("codex-autofix-btn"))
    fireEvent.click(screen.getByRole("button", { name: "Copy profile" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument())
    fireEvent.click(screen.getByRole("tab", { name: "Project" }))
    fireEvent.change(tomlInput, { target: { value: 'model = "o3"\n' } })
    expect(tomlInput.value).toContain("o3")

    // Precedence & -c: override model
    fireEvent.click(screen.getByRole("tab", { name: "Precedence & -c" }))
    fireEvent.change(screen.getByLabelText("Override model"), { target: { value: "codex-mini" } })
    expect(screen.getByTestId("codex-cli-preview").textContent).toContain("codex-mini")
  })

  it("restores Windows OS path from #cfg= hash", () => {
    const hash = encodeCodexConfigToHash({ ...DEFAULT_CODEX_CONFIG, os: "windows" })
    window.history.replaceState({}, "", `/tools/codex-config-generator${hash}`)
    render(<CodexConfigGeneratorPage />)
    expect(screen.getByTestId("codex-output-path")).toHaveTextContent("%USERPROFILE%\\.codex\\config.toml")
  })
})

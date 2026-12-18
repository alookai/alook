// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  get: vi.fn(),
  render: vi.fn(),
  initialize: vi.fn(),
}))

vi.mock("@streamdown/mermaid", () => ({ createMermaidPlugin: mocks.create }))
vi.mock("./streamdown-remark-plugins", () => ({ cjk: {}, math: {} }))

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  mocks.create.mockImplementation(() => ({ getMermaid: mocks.get }))
  mocks.get.mockReturnValue({ render: mocks.render, initialize: mocks.initialize })
})

afterEach(() => {
  document.head.querySelectorAll("[data-alook-mermaid-scratch]").forEach((el) => el.remove())
  document.body.innerHTML = ""
})

describe("streamdown-plugins off-flow mermaid scratch host", () => {
  it("isolates Mermaid's document.body scratch container out of flow during render and cleans up after resolve", async () => {
    const { mermaid } = await import("./streamdown-plugins")
    let observedPosition = ""
    let observedVisibility = ""
    let observedPointerEvents = ""
    mocks.render.mockImplementation(async (id: string) => {
      const scratch = document.createElement("div")
      scratch.id = `d${id}`
      document.body.appendChild(scratch)
      const computed = getComputedStyle(scratch)
      observedPosition = computed.position
      observedVisibility = computed.visibility
      observedPointerEvents = computed.pointerEvents
      return { svg: "<svg />" }
    })

    await mermaid.getMermaid().render("alook-mermaid-1", "graph TD; A-->B")

    expect(observedPosition).toBe("fixed")
    expect(observedVisibility).toBe("hidden")
    expect(observedPointerEvents).toBe("none")
    expect(document.getElementById("dalook-mermaid-1")).toBeNull()
    expect(document.head.querySelector("[data-alook-mermaid-scratch]")).toBeNull()
  })

  it("removes leftover scratch hosts and style rules when render throws", async () => {
    const { renderMermaidForShare } = await import("./streamdown-plugins")
    const failure = new Error("mermaid syntax error")
    mocks.render.mockImplementation(async (id: string) => {
      const scratch = document.createElement("div")
      scratch.id = `d${id}`
      document.body.appendChild(scratch)
      throw failure
    })

    await expect(renderMermaidForShare("share-err", "broken")).rejects.toBe(failure)
    expect(document.getElementById("dshare-err")).toBeNull()
    expect(document.head.querySelector("[data-alook-mermaid-scratch]")).toBeNull()
  })

  it("ref-counts concurrent renders so one finishing does not strip the other's off-flow style", async () => {
    const { mermaid } = await import("./streamdown-plugins")
    const firstGate = Promise.withResolvers<{ svg: string }>()
    const secondGate = Promise.withResolvers<{ svg: string }>()

    mocks.render
      .mockImplementationOnce(async (id: string) => {
        const scratch = document.createElement("div")
        scratch.id = `d${id}`
        document.body.appendChild(scratch)
        return firstGate.promise
      })
      .mockImplementationOnce(async (id: string) => {
        const scratch = document.createElement("div")
        scratch.id = `d${id}`
        document.body.appendChild(scratch)
        return secondGate.promise
      })

    const first = mermaid.getMermaid().render("concurrent-1", "graph TD; A-->B")
    const second = mermaid.getMermaid().render("concurrent-2", "graph TD; C-->D")
    await vi.waitFor(() => {
      expect(document.getElementById("dconcurrent-1")).not.toBeNull()
      expect(document.getElementById("dconcurrent-2")).not.toBeNull()
    })

    firstGate.resolve({ svg: "<svg />" })
    await first

    expect(document.getElementById("dconcurrent-1")).toBeNull()
    const secondScratch = document.getElementById("dconcurrent-2")!
    expect(secondScratch).not.toBeNull()
    expect(getComputedStyle(secondScratch).position).toBe("fixed")
    expect(document.head.querySelector("[data-alook-mermaid-scratch]")).not.toBeNull()

    secondGate.resolve({ svg: "<svg />" })
    await second

    expect(document.getElementById("dconcurrent-2")).toBeNull()
    expect(document.head.querySelector("[data-alook-mermaid-scratch]")).toBeNull()
  })

  it("escapes control characters in scratch selectors and only removes direct document.body children", async () => {
    const { mermaid } = await import("./streamdown-plugins")
    const wrapper = document.createElement("div")
    const nested = document.createElement("span")
    nested.id = "dnested-1"
    wrapper.appendChild(nested)
    document.body.appendChild(wrapper)

    let observedCssText = ""
    mocks.render.mockImplementationOnce(async () => {
      observedCssText = document.head.querySelector("[data-alook-mermaid-scratch]")?.textContent ?? ""
      return { svg: "<svg />" }
    })

    await mermaid.getMermaid().render("nested-1", "graph TD; A-->B")
    expect(document.getElementById("dnested-1")).toBe(nested)

    mocks.render.mockImplementationOnce(async () => {
      observedCssText = document.head.querySelector("[data-alook-mermaid-scratch]")?.textContent ?? ""
      return { svg: "<svg />" }
    })

    await mermaid.getMermaid().render("line\nbreak\r\f\"id", "graph TD; A-->B")
    expect(observedCssText).toContain('body > [id="dline\\a break\\d \\c \\"id"]')
    expect(document.head.querySelector("[data-alook-mermaid-scratch]")).toBeNull()
  })

  it("normalizes lab()/oklch() CSS custom properties into Mermaid-safe hex/rgb colors", async () => {
    document.body.style.setProperty("--diagram-bg", "lab(100% 0 0)")
    document.body.style.setProperty("--diagram-surface", "oklch(0.95 0.01 80)")
    document.body.style.setProperty("--diagram-text", "#222222")
    mocks.render.mockResolvedValueOnce({ svg: "<svg />" })
    const { mermaid } = await import("./streamdown-plugins")

    await mermaid.getMermaid().render("color-norm", "graph TD; A-->B")

    const config = mocks.initialize.mock.calls.at(-1)?.[0] as {
      themeVariables?: Record<string, string>
    }
    expect(config?.themeVariables?.secondaryColor).toMatch(/^#[0-9a-f]{6}$/i)
    expect(config?.themeVariables?.primaryColor).toMatch(/^#[0-9a-f]{6}$/i)
    expect(config?.themeVariables?.textColor).toBe("#222222")
    document.body.style.removeProperty("--diagram-bg")
    document.body.style.removeProperty("--diagram-surface")
    document.body.style.removeProperty("--diagram-text")
  })

  it("converts modern CSS colors through canvas 2d pixel readback when available", async () => {
    const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      fillStyle: "",
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      getImageData: vi.fn()
        .mockReturnValueOnce({ data: new Uint8ClampedArray([240, 238, 234, 255]) })
        .mockReturnValueOnce({ data: new Uint8ClampedArray([255, 255, 255, 128]) }),
    } as unknown as CanvasRenderingContext2D)
    document.body.style.setProperty("--diagram-surface", "oklch(0.95 0.01 80)")
    document.body.style.setProperty("--diagram-bg", "oklch(1 0 0 / 50%)")
    mocks.render.mockResolvedValueOnce({ svg: "<svg />" })
    const { mermaid } = await import("./streamdown-plugins")

    await mermaid.getMermaid().render("color-canvas", "graph TD; A-->B")

    const config = mocks.initialize.mock.calls.at(-1)?.[0] as {
      themeVariables?: Record<string, string>
    }
    expect(config?.themeVariables?.primaryColor).toBe("#f0eeea")
    expect(config?.themeVariables?.secondaryColor).toBe("rgba(255, 255, 255, 0.502)")
    document.body.style.removeProperty("--diagram-surface")
    document.body.style.removeProperty("--diagram-bg")
    getContextSpy.mockRestore()
  })
})

import { beforeEach, describe, expect, it, vi } from "vitest"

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
  mocks.render.mockResolvedValue({ svg: '<svg aria-label="Diagram" />' })
})

const EXPECTED_SECURE_KEYS = [
  "secure",
  "securityLevel",
  "startOnLoad",
  "maxTextSize",
  "suppressErrorRendering",
  "maxEdges",
  "themeCSS",
  "htmlLabels",
  "flowchart",
  "class",
  "fontFamily",
  "altFontFamily",
]

describe("deferred diagram engine", () => {
  it("loads on first render, fails closed without DOMParser, pins secure keys without injecting flowchart, and reuses the engine", async () => {
    const { mermaid } = await import("./streamdown-plugins")
    const instance = mermaid.getMermaid()
    expect(mocks.create).not.toHaveBeenCalled()
    expect(await instance.render("one", "graph TD; A-->B")).toEqual({ svg: "" })
    const createdConfig = mocks.create.mock.calls[0]?.[0]?.config as Record<string, unknown>
    expect(createdConfig).toEqual(expect.objectContaining({
      theme: "base", fontFamily: "ui-sans-serif, system-ui, sans-serif",
      securityLevel: "strict", htmlLabels: false, secure: EXPECTED_SECURE_KEYS,
      themeVariables: expect.objectContaining({ primaryColor: "#eceae6", primaryTextColor: "#2d2a26" }),
    }))
    expect(createdConfig).not.toHaveProperty("flowchart")
    expect(createdConfig).not.toHaveProperty("class")
    await instance.render("two", "graph TD; C-->D")
    expect(mocks.create).toHaveBeenCalledTimes(1)
    expect(mocks.render).toHaveBeenLastCalledWith("two", "graph TD; C-->D")
  })

  it("preserves initial and updated configuration, pins flowchart.htmlLabels only when flowchart is provided, and forwards rendering errors", async () => {
    const { mermaid } = await import("./streamdown-plugins")
    const instance = mermaid.getMermaid({ theme: "dark" })
    await instance.render("one", "graph TD; A-->B")
    expect(mocks.initialize).toHaveBeenLastCalledWith({
      theme: "dark",
      securityLevel: "strict",
      htmlLabels: false,
      secure: EXPECTED_SECURE_KEYS,
    })
    instance.initialize({
      theme: "forest",
      securityLevel: "loose",
      htmlLabels: true,
      secure: [],
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- verify deprecated flowchart.htmlLabels override is pinned false when provided
      flowchart: { htmlLabels: true, curve: "basis" },
      class: { htmlLabels: true, padding: 12 },
    })
    const error = new Error("invalid diagram")
    mocks.render.mockRejectedValueOnce(error)
    await expect(instance.render("bad", "invalid")).rejects.toBe(error)
    expect(mocks.initialize).toHaveBeenLastCalledWith({
      theme: "forest",
      securityLevel: "strict",
      htmlLabels: false,
      secure: EXPECTED_SECURE_KEYS,
      flowchart: { curve: "basis", htmlLabels: false },
      class: { padding: 12, htmlLabels: false },
    })
    await expect(instance.render("next", "graph TD; A-->B")).resolves.toEqual({ svg: "" })
  })

  it("captures each concurrent render configuration and initializes every fresh per-render handle", async () => {
    const { mermaid } = await import("./streamdown-plugins")
    const seen: string[] = []
    mocks.get.mockImplementation(() => {
      let localTheme = "default"
      return {
        initialize(config: { theme?: string }) {
          mocks.initialize(config)
          localTheme = config.theme ?? "default"
        },
        async render(id: string, source: string) {
          seen.push(localTheme)
          return mocks.render(id, source)
        },
      }
    })
    const dark = mermaid.getMermaid({ theme: "dark" }).render("dark", "graph TD; A-->B")
    const forest = mermaid.getMermaid({ theme: "forest" }).render("forest", "graph TD; C-->D")
    await Promise.all([dark, forest])
    expect(seen).toEqual(["dark", "forest"])
    expect(mocks.initialize).toHaveBeenCalledTimes(2)
    await mermaid.getMermaid().render("again", "graph TD; E-->F")
    expect(seen).toEqual(["dark", "forest", "forest"])
    expect(mocks.initialize).toHaveBeenCalledTimes(3)
  })

  it("allows retry if engine initialization fails", async () => {
    const { mermaid } = await import("./streamdown-plugins")
    const error = new Error("engine unavailable")
    mocks.create.mockImplementationOnce(() => { throw error })
    const instance = mermaid.getMermaid()
    await expect(instance.render("one", "graph TD; A-->B")).rejects.toBe(error)
    await expect(instance.render("two", "graph TD; A-->B")).resolves.toEqual({ svg: "" })
    expect(mocks.create).toHaveBeenCalledTimes(2)
  })

  it("renders Mermaid for share cards with pinned secure keys, fails closed without DOMParser, and restores normal config afterward", async () => {
    const { mermaid, renderMermaidForShare } = await import("./streamdown-plugins")
    await expect(renderMermaidForShare("share-1", "graph TD; A-->B")).resolves.toEqual({ svg: "" })
    const shareConfig = mocks.initialize.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(shareConfig).toEqual(expect.objectContaining({
      securityLevel: "strict",
      htmlLabels: false,
      secure: EXPECTED_SECURE_KEYS,
    }))
    expect(shareConfig).not.toHaveProperty("flowchart")
    expect(mocks.render).toHaveBeenLastCalledWith("share-1", "graph TD; A-->B")

    await mermaid.getMermaid({ theme: "dark" }).render("live-1", "graph TD; C-->D")
    expect(mocks.initialize).toHaveBeenLastCalledWith({
      theme: "dark",
      securityLevel: "strict",
      htmlLabels: false,
      secure: EXPECTED_SECURE_KEYS,
    })
  })
})

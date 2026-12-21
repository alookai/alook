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

  it("pins securityLevel strict and htmlLabels false on live browser Mermaid renders and sanitizes rendered SVG", async () => {
    mocks.render.mockResolvedValueOnce({
      svg: '<svg id="m1" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50" onload="alert(1)"><script>alert(2)</script><foreignObject width="20" height="20"><div>bad</div></foreignObject><g><text>Safe</text></g></svg>',
    })
    const { mermaid } = await import("./streamdown-plugins")

    const rendered = await mermaid.getMermaid().render("live-sec", "graph TD; A-->B")

    expect(mocks.initialize).toHaveBeenLastCalledWith(expect.objectContaining({
      securityLevel: "strict",
      htmlLabels: false,
      flowchart: { htmlLabels: false },
    }))
    expect(rendered.svg).not.toContain("<script")
    expect(rendered.svg.toLowerCase()).not.toContain("foreignobject")
    expect(rendered.svg).not.toContain("onload")
    expect(rendered.svg).toContain("<text>Safe</text>")
  })
})

describe("sanitizeMermaidSvg", () => {
  it("strips active elements, event handlers, unsafe URLs, and external CSS while preserving valid Mermaid SVG", async () => {
    const { sanitizeMermaidSvg } = await import("./streamdown-plugins")
    const malicious = [
      '<svg id="alook-mermaid-1" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 320 120" onload="alert(1)">',
      '<style>',
      '@import url("https://evil.example/a.css");',
      "@import 'https://evil.example/b.css';",
      '#alook-mermaid-1 .node > rect { fill: #eceae6; stroke: #e0ddd9; }',
      '#alook-mermaid-1 path.edge { marker-end: url(#alook-mermaid-1_flowchart-v2-pointEnd); }',
      '.leak1 { background-image: url("https://evil.example/pixel.png"); }',
      '.leak2 { background: \\75\\72\\6c(http://evil.example/esc.png); }',
      '.leak3 { fill: url(javascript:alert(1)); }',
      '.leak4 { fill: url(data:text/html,alert(1)); }',
      '.leak5 { width: expression(alert(1)); }',
      '</style>',
      '<defs><marker id="alook-mermaid-1_flowchart-v2-pointEnd" markerWidth="8" markerHeight="8" refX="5" refY="5"><path d="M 0 0 L 10 5 L 0 10 z" /></marker></defs>',
      '<script>window.__pwned = true</script>',
      '<foreignObject width="100" height="40"><div xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="alert(1)" /></div></foreignObject>',
      '<iframe src="https://evil.example"></iframe>',
      '<object data="https://evil.example/x.swf"></object>',
      '<embed src="https://evil.example/x.swf" />',
      '<link rel="stylesheet" href="https://evil.example/x.css" />',
      '<meta http-equiv="refresh" content="0;url=https://evil.example" />',
      '<base href="https://evil.example/" />',
      '<set attributeName="href" to="javascript:alert(1)" />',
      '<title><img src="x" onerror="alert(1)" />Flow Title</title>',
      '<g class="node" onclick="alert(1)" onmouseover="alert(2)">',
      '<a href="javascript:alert(1)" xlink:href="vbscript:msgbox(1)"><rect width="80" height="40" style="fill: #fff; background: url(https://evil.example/s.png)" /></a>',
      '<a href="data:text/html,&lt;script&gt;alert(1)&lt;/script&gt;"><text><tspan>Node A</tspan></text></a>',
      '<a href="https://evil.example/phish"><text>External</text></a>',
      '<image href="https://evil.example/track.png" xlink:href="http://evil.example/track2.png" src="https://evil.example/track3.png" />',
      '<use href="#alook-mermaid-1_flowchart-v2-pointEnd" xlink:href="#alook-mermaid-1_flowchart-v2-pointEnd" />',
      '<path d="M0 0 L100 50" marker-end="url(#alook-mermaid-1_flowchart-v2-pointEnd)" filter="url(https://evil.example/f.svg#x)" />',
      '</g>',
      '</svg>',
    ].join("")

    const cleaned = sanitizeMermaidSvg(malicious)
    const doc = new DOMParser().parseFromString(cleaned, "text/html")
    const svg = doc.body.querySelector("svg")

    expect(svg).not.toBeNull()
    expect(doc.body.querySelectorAll("script, foreignObject, foreignobject, iframe, object, embed, link, meta, base, set, img")).toHaveLength(0)
    expect(svg?.getAttribute("onload")).toBeNull()
    expect(svg?.getAttribute("viewBox")).toBe("0 0 320 120")

    const group = svg?.querySelector("g.node")
    expect(group).not.toBeNull()
    expect(group?.getAttribute("onclick")).toBeNull()
    expect(group?.getAttribute("onmouseover")).toBeNull()

    const links = Array.from(svg?.querySelectorAll("a") ?? [])
    for (const link of links) {
      expect(link.getAttribute("href")).toBeNull()
      expect(link.getAttribute("xlink:href")).toBeNull()
    }

    const image = svg?.querySelector("image")
    expect(image?.getAttribute("href")).toBeNull()
    expect(image?.getAttribute("xlink:href")).toBeNull()
    expect(image?.getAttribute("src")).toBeNull()

    const useEl = svg?.querySelector("use")
    expect(useEl?.getAttribute("href")).toBe("#alook-mermaid-1_flowchart-v2-pointEnd")

    const edgePath = svg?.querySelector('path[d="M0 0 L100 50"]')
    expect(edgePath?.getAttribute("marker-end")).toBe("url(#alook-mermaid-1_flowchart-v2-pointEnd)")
    expect(edgePath?.getAttribute("filter")).toBeNull()

    const rect = svg?.querySelector("rect")
    expect(rect?.getAttribute("style")).toContain("fill: #fff")
    expect(rect?.getAttribute("style")).not.toContain("evil.example")

    const styleText = svg?.querySelector("style")?.textContent ?? ""
    expect(styleText).toContain("#alook-mermaid-1 .node > rect")
    expect(styleText).toContain("url(#alook-mermaid-1_flowchart-v2-pointEnd)")
    expect(styleText.toLowerCase()).not.toContain("@import")
    expect(styleText).not.toContain("evil.example")
    expect(styleText.toLowerCase()).not.toContain("javascript:")
    expect(styleText.toLowerCase()).not.toContain("data:text/html")
    expect(styleText.toLowerCase()).not.toContain("expression(")

    expect(svg?.querySelector("defs marker#alook-mermaid-1_flowchart-v2-pointEnd")).not.toBeNull()
    expect(svg?.querySelector("text tspan")?.textContent).toBe("Node A")
    expect(svg?.querySelector("title")?.textContent).toBe("Flow Title")
  })

  it("neutralizes malformed HTML-breakout payloads and trailing scripts outside svg", async () => {
    const { sanitizeMermaidSvg } = await import("./streamdown-plugins")
    const breakout = '<svg><style>.a{fill:url(data:text/html,<script>alert(1)</script>)}</style><text>Safe</text></svg><script>alert("trailing")</script>'
    const cleaned = sanitizeMermaidSvg(breakout)
    const doc = new DOMParser().parseFromString(cleaned, "text/html")
    expect(doc.body.querySelectorAll("script")).toHaveLength(0)
    expect(cleaned).not.toContain("trailing")
    expect(cleaned).not.toContain("alert(")
    expect(doc.body.querySelector("svg text")?.textContent).toBe("Safe")
  })

  it("returns empty string when input contains no svg root", async () => {
    const { sanitizeMermaidSvg } = await import("./streamdown-plugins")
    expect(sanitizeMermaidSvg("<script>alert(1)</script><div>nope</div>")).toBe("")
  })
})

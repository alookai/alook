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

  it("pins securityLevel strict, htmlLabels false, and secure keys without injecting flowchart on live renders", async () => {
    mocks.render.mockResolvedValueOnce({
      svg: '<svg id="m1" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50" onload="alert(1)"><script>alert(2)</script><foreignObject width="20" height="20"><div>bad</div></foreignObject><g><text>Safe</text></g></svg>',
    })
    const { mermaid } = await import("./streamdown-plugins")

    const rendered = await mermaid.getMermaid().render("live-sec", "graph TD; A-->B")

    const liveConfig = mocks.initialize.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(liveConfig).toEqual(expect.objectContaining({
      securityLevel: "strict",
      htmlLabels: false,
      secure: [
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
      ],
    }))
    expect(liveConfig).not.toHaveProperty("flowchart")
    expect(liveConfig).not.toHaveProperty("class")
    expect(rendered.svg).not.toContain("<script")
    expect(rendered.svg.toLowerCase()).not.toContain("foreignobject")
    expect(rendered.svg).not.toContain("onload")
    expect(rendered.svg).toContain("<text>Safe</text>")
  })

  it("initializes every fresh per-render handle with live theme and fontFamily across repeated same-theme renders", async () => {
    const renderedConfigs: Array<Record<string, unknown>> = []
    let pluginDefaults: Record<string, unknown> = {}
    mocks.create.mockImplementation((opts?: { config?: Record<string, unknown> }) => {
      pluginDefaults = { ...(opts?.config ?? {}) }
      return {
        getMermaid() {
          let localConfig: Record<string, unknown> = { ...pluginDefaults }
          return {
            initialize(next: Record<string, unknown>) {
              mocks.initialize(next)
              localConfig = { ...pluginDefaults, ...next }
            },
            async render() {
              renderedConfigs.push(localConfig)
              return { svg: "<svg><text>Diagram</text></svg>" }
            },
          }
        },
      }
    })

    document.documentElement.classList.add("dark")
    document.body.style.setProperty("--font-sans", '"Plus Jakarta Sans", sans-serif')
    document.body.style.setProperty("--diagram-surface", "#141414")
    document.body.style.setProperty("--diagram-text", "#ededed")
    try {
      const { mermaid } = await import("./streamdown-plugins")
      await mermaid.getMermaid().render("dark-1", "graph TD; A-->B")
      await mermaid.getMermaid().render("dark-2", "graph TD; C-->D")

      expect(renderedConfigs).toHaveLength(2)
      for (const config of renderedConfigs) {
        expect(config.fontFamily).toBe('"Plus Jakarta Sans", sans-serif')
        expect((config.themeVariables as Record<string, string> | undefined)?.primaryColor).toBe("#141414")
        expect((config.themeVariables as Record<string, string> | undefined)?.textColor).toBe("#ededed")
        expect(config.htmlLabels).toBe(false)
      }

      document.documentElement.classList.remove("dark")
      document.body.style.setProperty("--diagram-surface", "#eceae6")
      document.body.style.setProperty("--diagram-text", "#2d2a26")
      await mermaid.getMermaid().render("light-1", "graph TD; E-->F")
      await mermaid.getMermaid().render("light-2", "graph TD; G-->H")

      expect(renderedConfigs).toHaveLength(4)
      for (const config of renderedConfigs.slice(2)) {
        expect(config.fontFamily).toBe('"Plus Jakarta Sans", sans-serif')
        expect((config.themeVariables as Record<string, string> | undefined)?.primaryColor).toBe("#eceae6")
        expect((config.themeVariables as Record<string, string> | undefined)?.textColor).toBe("#2d2a26")
        expect(config.htmlLabels).toBe(false)
      }
    } finally {
      document.documentElement.classList.remove("dark")
      document.body.style.removeProperty("--font-sans")
      document.body.style.removeProperty("--diagram-surface")
      document.body.style.removeProperty("--diagram-text")
    }
  })

  it("fails closed with empty SVG when DOMParser is unavailable", async () => {
    mocks.render.mockResolvedValue({ svg: '<svg><script>alert(1)</script><text>Leak</text></svg>' })
    const { mermaid, renderMermaidForShare } = await import("./streamdown-plugins")
    const { sanitizeMermaidSvg } = await import("./mermaid-svg-sanitizer")
    vi.stubGlobal("DOMParser", undefined)
    try {
      expect(sanitizeMermaidSvg('<svg><text>Leak</text></svg>')).toBe("")
      await expect(mermaid.getMermaid().render("no-domparser", "graph TD; A-->B")).resolves.toEqual({ svg: "" })
      await expect(renderMermaidForShare("no-domparser-share", "graph TD; A-->B")).resolves.toEqual({ svg: "" })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("blocks %%{init}%% themeCSS and htmlLabels overrides in Mermaid 11 without deprecation warnings", async () => {
    const { MERMAID_SECURITY_CONFIG } = await import("./streamdown-plugins")
    const actualStreamdownMermaid = await vi.importActual<typeof import("@streamdown/mermaid")>("@streamdown/mermaid")
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const svgProto = SVGElement.prototype as unknown as {
      getBBox?: () => DOMRect
      getComputedTextLength?: () => number
    }
    const prevGetBBox = svgProto.getBBox
    const prevGetComputedTextLength = svgProto.getComputedTextLength
    svgProto.getBBox = () => ({
      x: 0,
      y: 0,
      width: 100,
      height: 24,
      top: 0,
      left: 0,
      bottom: 24,
      right: 100,
      toJSON: () => ({}),
    })
    svgProto.getComputedTextLength = () => 40
    try {
      const realRenderer = actualStreamdownMermaid
        .createMermaidPlugin({ config: MERMAID_SECURITY_CONFIG })
        .getMermaid()
      const rendered = await realRenderer.render(
        "init-sec-check",
        [
          "%%{init: {'themeCSS': '@import url(\"https://evil.example/leak.css\"); rect { fill: url(https://evil.example/p.png); }', 'htmlLabels': true, 'flowchart': {'htmlLabels': true}}}%%",
          "flowchart TD",
          "  A[Alpha] --> B[Beta]",
        ].join("\n"),
      )
      expect(rendered.svg).toContain("<svg")
      expect(rendered.svg).not.toContain("evil.example")
      expect(rendered.svg.toLowerCase()).not.toContain("foreignobject")
      expect(warnSpy.mock.calls.flat().join(" ")).not.toContain("flowchart.htmlLabels is deprecated")

      const classRendered = await realRenderer.render(
        "init-class-font-check",
        [
          '%%{init:{"fontFamily":"sans-serif; background-image: url(https://evil.example/leak)","altFontFamily":"url(https://evil.example/alt)","class":{"htmlLabels":true}}}%%',
          "classDiagram",
          "  class Foo",
        ].join("\n"),
      )
      expect(classRendered.svg).toContain("<svg")
      expect(classRendered.svg).not.toContain("evil.example")
      expect(classRendered.svg.toLowerCase()).not.toContain("foreignobject")
    } finally {
      if (prevGetBBox) svgProto.getBBox = prevGetBBox
      else delete svgProto.getBBox
      if (prevGetComputedTextLength) svgProto.getComputedTextLength = prevGetComputedTextLength
      else delete svgProto.getComputedTextLength
      warnSpy.mockRestore()
    }
  })
})

describe("sanitizeMermaidSvg", () => {
  it("strips active elements, event handlers, unsafe URLs, and external CSS while preserving valid Mermaid SVG", async () => {
    const { sanitizeMermaidSvg } = await import("./mermaid-svg-sanitizer")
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
    expect(doc.body.querySelectorAll("script, foreignObject, foreignobject, iframe, object, embed, link, meta, base, set, img, image")).toHaveLength(0)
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

    expect(svg?.querySelector("image")).toBeNull()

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

  it("blocks stacked backslash and \\5c escape bypasses across <style>, inline style, and SVG attributes", async () => {
    const { sanitizeMermaidSvg } = await import("./mermaid-svg-sanitizer")
    const payload = [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">',
      '<style>',
      '@\\\\69 mport url("https://evil.example/d1.css");',
      '@\\\\\\\\69 mport "https://evil.example/d2.css";',
      '@\\5c 69 mport url("https://evil.example/d3.css");',
      '.a { background: \\\\75 rl(https://evil.example/a.png); }',
      '.b { background: \\\\\\\\75 rl(https://evil.example/b.png); }',
      '.c { background: \\5c 75 rl(https://evil.example/c.png); }',
      '.d { background: \\1 0\\2 \\5c 69 mage-set("https://evil.example/d.png" 1x); }',
      '.ok { fill: #2d2a26; }',
      '</style>',
      '<rect id="r1" width="20" height="20" style="fill: #fff; background: \\\\75 rl(https://evil.example/inline1.png); mask-image: \\\\\\\\75 rl(https://evil.example/inline2.png); list-style: \\5c 75 rl(https://evil.example/inline3.png)" />',
      '<path id="p1" d="M0 0 L10 10" filter="\\\\75 rl(https://evil.example/f1.svg#x)" clip-path="\\\\\\\\75 rl(https://evil.example/f2.svg#x)" mask="\\5c 75 rl(https://evil.example/f3.svg#x)" fill="\\5c 69 mage-set(url(https://evil.example/f4.png) 1x)" />',
      '</svg>',
    ].join("")

    const cleaned = sanitizeMermaidSvg(payload)
    const doc = new DOMParser().parseFromString(cleaned, "text/html")
    const svg = doc.body.querySelector("svg")
    const styleText = svg?.querySelector("style")?.textContent ?? ""
    const rectStyle = svg?.querySelector("#r1")?.getAttribute("style") ?? ""
    const pathEl = svg?.querySelector("#p1")

    expect(cleaned).not.toContain("\\")
    expect(cleaned).not.toContain("evil.example")
    expect(styleText.toLowerCase()).not.toContain("@import")
    expect(styleText.toLowerCase()).not.toContain("image-set")
    expect(styleText).toContain(".ok { fill: #2d2a26; }")
    expect(rectStyle).toContain("fill: #fff")
    expect(rectStyle).not.toContain("evil.example")
    expect(pathEl?.getAttribute("filter")).toBeNull()
    expect(pathEl?.getAttribute("clip-path")).toBeNull()
    expect(pathEl?.getAttribute("mask")).toBeNull()
    expect(pathEl?.getAttribute("fill")).toBeNull()
  })

  it("blocks @import/@charset/url() splice reconstruction, all data: URLs, and repeated control-char attributes", async () => {
    const { sanitizeMermaidSvg } = await import("./mermaid-svg-sanitizer")
    const payload = [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">',
      '<style>',
      '@im@import;port "data:text/css;base64,Ym9keXtiYWNrZ3JvdW5kOnJlZH0=";',
      '@im@import;port "/api/v1/me";',
      '@ch@charset;arset "utf-8";',
      '.u { background: u@import;rl("/api/v1/me"); }',
      '.d { content: "data:text/css;base64,Ym9keXt9"; }',
      '.ok { fill: #2d2a26; }',
      '</style>',
      '<rect id="r2" width="10" height="10" data-first="a\u0007b" data-second="c\u0007d" fill="data:text/css;base64,Ym9keXt9" style="fill: #fff; content: \'data:text/css;base64,Ym9keXt9\'" />',
      '</svg>',
    ].join("")

    const cleaned = sanitizeMermaidSvg(payload)
    const doc = new DOMParser().parseFromString(cleaned, "text/html")
    const svg = doc.body.querySelector("svg")
    const styleText = svg?.querySelector("style")?.textContent ?? ""
    const rect = svg?.querySelector("#r2")

    expect(styleText.toLowerCase()).not.toContain("@import")
    expect(styleText.toLowerCase()).not.toContain("@charset")
    expect(styleText.toLowerCase()).not.toContain("url(")
    expect(styleText.toLowerCase()).not.toContain("data:")
    expect(styleText).toContain(".ok { fill: #2d2a26; }")
    expect(rect?.getAttribute("fill")).toBeNull()
    expect(rect?.getAttribute("style")?.toLowerCase() ?? "").not.toContain("data:")
    expect(rect?.getAttribute("data-first")).toBe("ab")
    expect(rect?.getAttribute("data-second")).toBe("cd")
  })

  it("enforces explicit SVG element allowlist and http://www.w3.org/2000/svg namespace in Stage 2", async () => {
    const { sanitizeMermaidSvg } = await import("./mermaid-svg-sanitizer")
    const payload = [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80">',
      '<defs><filter id="drop"><feDropShadow dx="0" dy="1" stdDeviation="1" /><feImage href="https://evil.example/fe.png" /></filter></defs>',
      '<xmp><img src="x" onerror="alert(1)" /></xmp>',
      '<math><mtext><img src="x" onerror="alert(2)" /></mtext><annotation-xml encoding="text/html"><script>alert(3)</script></annotation-xml></math>',
      '<animateColor attributeName="fill" from="red" to="blue" />',
      '<discard begin="1s" />',
      '<noembed><script>alert(4)</script></noembed>',
      '<a xmlns="http://www.w3.org/1999/xhtml" href="javascript:alert(5)">html-link</a>',
      '<g filter="url(#drop)"><rect width="40" height="20" /><text>Allowed</text></g>',
      '</svg>',
    ].join("")

    const cleaned = sanitizeMermaidSvg(payload)
    const doc = new DOMParser().parseFromString(cleaned, "text/html")
    const svg = doc.body.querySelector("svg")

    expect(svg).not.toBeNull()
    expect(svg?.namespaceURI).toBe("http://www.w3.org/2000/svg")
    expect(doc.body.querySelectorAll("xmp, math, annotation-xml, animatecolor, animateColor, feimage, feImage, discard, noembed, script, img")).toHaveLength(0)
    expect(cleaned).not.toContain("html-link")
    expect(cleaned).not.toContain("evil.example")
    expect(svg?.querySelector("filter feDropShadow, filter fedropshadow")).not.toBeNull()
    expect(svg?.querySelector("g")?.getAttribute("filter")).toBe("url(#drop)")
    expect(svg?.querySelector("text")?.textContent).toBe("Allowed")
    for (const el of Array.from(svg?.querySelectorAll("*") ?? [])) {
      expect(el.namespaceURI).toBe("http://www.w3.org/2000/svg")
    }
  })

  it("neutralizes malformed HTML-breakout payloads and trailing scripts outside svg", async () => {
    const { sanitizeMermaidSvg } = await import("./mermaid-svg-sanitizer")
    const breakout = '<svg><style>.a{fill:url(data:text/html,<script>alert(1)</script>)}</style><text>Safe</text></svg><script>alert("trailing")</script>'
    const cleaned = sanitizeMermaidSvg(breakout)
    const doc = new DOMParser().parseFromString(cleaned, "text/html")
    expect(doc.body.querySelectorAll("script")).toHaveLength(0)
    expect(cleaned).not.toContain("trailing")
    expect(cleaned).not.toContain("alert(")
    expect(doc.body.querySelector("svg text")?.textContent).toBe("Safe")
  })

  it("returns empty string when input contains no svg root", async () => {
    const { sanitizeMermaidSvg } = await import("./mermaid-svg-sanitizer")
    expect(sanitizeMermaidSvg("<script>alert(1)</script><div>nope</div>")).toBe("")
  })
})

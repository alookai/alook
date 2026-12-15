import type { DiagramPlugin, MermaidConfig, MermaidInstance, MermaidPluginOptions } from "@streamdown/mermaid";

const LIGHT_MERMAID_VARS = {
  primaryColor: "#eceae6",
  primaryTextColor: "#2d2a26",
  primaryBorderColor: "#e0ddd9",
  lineColor: "#7d7972",
  secondaryColor: "#f5f4f2",
  tertiaryColor: "#faf9f8",
  noteBkgColor: "#f5f4f2",
  noteTextColor: "#2d2a26",
  noteBorderColor: "#e0ddd9",
  textColor: "#2d2a26",
  mainBkg: "#eceae6",
  nodeBorder: "#e0ddd9",
  clusterBkg: "#f5f4f2",
  clusterBorder: "#e0ddd9",
  edgeLabelBackground: "#fdfcfb",
  fontSize: "14px",
} as const

const DARK_MERMAID_VARS = {
  primaryColor: "#141414",
  primaryTextColor: "#ededed",
  primaryBorderColor: "#2a2a2a",
  lineColor: "#8c8c8c",
  secondaryColor: "#0d0d0d",
  tertiaryColor: "#1a1a1a",
  noteBkgColor: "#141414",
  noteTextColor: "#ededed",
  noteBorderColor: "#2a2a2a",
  textColor: "#ededed",
  mainBkg: "#141414",
  nodeBorder: "#2a2a2a",
  clusterBkg: "#0d0d0d",
  clusterBorder: "#2a2a2a",
  edgeLabelBackground: "#0d0d0d",
  fontSize: "14px",
} as const

function readLiveMermaidConfig(override?: MermaidConfig): MermaidConfig {
  const isBrowser = typeof document !== "undefined" && typeof getComputedStyle === "function"
  const dark = isBrowser && (
    document.documentElement.classList.contains("dark") ||
    document.documentElement.getAttribute("data-color-mode") === "dark"
  )
  const fallback = dark ? DARK_MERMAID_VARS : LIGHT_MERMAID_VARS
  if (!isBrowser) {
    return {
      theme: "base",
      themeVariables: { ...fallback },
      fontFamily: "ui-sans-serif, system-ui, sans-serif",
      ...override,
    }
  }
  const style = getComputedStyle(document.body ?? document.documentElement)
  const pick = (name: string, fb: string) => style.getPropertyValue(name).trim() || fb
  const surface = pick("--diagram-surface", fallback.mainBkg)
  const bg = pick("--diagram-bg", fallback.secondaryColor)
  const border = pick("--diagram-border", fallback.nodeBorder)
  const text = pick("--diagram-text", fallback.textColor)
  const line = pick("--diagram-line", fallback.lineColor)
  return {
    theme: "base",
    themeVariables: {
      primaryColor: surface,
      primaryTextColor: text,
      primaryBorderColor: border,
      lineColor: line,
      secondaryColor: bg,
      tertiaryColor: surface,
      noteBkgColor: bg,
      noteTextColor: text,
      noteBorderColor: border,
      textColor: text,
      mainBkg: surface,
      nodeBorder: border,
      clusterBkg: bg,
      clusterBorder: border,
      edgeLabelBackground: bg,
      fontSize: "14px",
    },
    fontFamily: pick("--font-sans", "ui-sans-serif, system-ui, sans-serif"),
    ...override,
  }
}

const options: MermaidPluginOptions = {
  config: {
    theme: "base",
    themeVariables: { ...LIGHT_MERMAID_VARS },
    fontFamily: "ui-sans-serif, system-ui, sans-serif",
  },
};

let engine: Promise<DiagramPlugin> | undefined;
let configuration: MermaidConfig | undefined;
let revision = 0;
let appliedRevision = -1;
let appliedLiveSignature = "";

const activeMermaidScratchCounts = new Map<string, number>();
let mermaidScratchStyle: HTMLStyleElement | null = null;

function formatScratchSelector(elementId: string): string {
  const escaped = elementId
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/[\r\n\f]/g, (ch) => `\\${ch.codePointAt(0)!.toString(16)} `);
  return `body > [id="${escaped}"]`;
}

function syncMermaidScratchStyle(): void {
  if (typeof document === "undefined" || !document.head) return;
  if (activeMermaidScratchCounts.size === 0) {
    mermaidScratchStyle?.remove();
    mermaidScratchStyle = null;
    return;
  }
  if (!mermaidScratchStyle || !mermaidScratchStyle.isConnected) {
    mermaidScratchStyle = document.createElement("style");
    mermaidScratchStyle.setAttribute("data-alook-mermaid-scratch", "");
    document.head.appendChild(mermaidScratchStyle);
  }
  const selectors = Array.from(activeMermaidScratchCounts.keys(), formatScratchSelector).join(", ");
  mermaidScratchStyle.textContent = `${selectors} { position: fixed !important; left: 0 !important; top: 0 !important; width: 100vw !important; visibility: hidden !important; pointer-events: none !important; z-index: -1 !important; }`;
}

// @streamdown/mermaid forwards only (id, source) to mermaid.render, which appends
// an in-flow <div id="d<id>"><svg width="100%"> (150px default SVG height) directly
// to document.body. Pinning that scratch host fixed+hidden keeps renders out of
// document flow in production and Storybook, and removes any leftover node on error.
async function withOffFlowMermaidRender<T>(id: string, run: () => Promise<T>): Promise<T> {
  if (typeof document === "undefined") {
    return run();
  }
  const scratchIds = [`d${id}`, `i${id}`];
  for (const scratchId of scratchIds) {
    activeMermaidScratchCounts.set(scratchId, (activeMermaidScratchCounts.get(scratchId) ?? 0) + 1);
  }
  syncMermaidScratchStyle();
  try {
    return await run();
  } finally {
    for (const scratchId of scratchIds) {
      const remaining = (activeMermaidScratchCounts.get(scratchId) ?? 1) - 1;
      if (remaining <= 0) {
        activeMermaidScratchCounts.delete(scratchId);
        const scratchEl = document.getElementById(scratchId);
        if (scratchEl?.parentElement === document.body) {
          scratchEl.remove();
        }
      } else {
        activeMermaidScratchCounts.set(scratchId, remaining);
      }
    }
    syncMermaidScratchStyle();
  }
}

const instance: MermaidInstance = {
  initialize(next) {
    configuration = next;
    revision += 1;
  },
  async render(id, source) {
    const renderConfiguration = configuration;
    const renderRevision = revision;
    engine ??= import("@streamdown/mermaid")
      .then(({ createMermaidPlugin }) => createMermaidPlugin(options))
      .catch((error: unknown) => {
        engine = undefined;
        throw error;
      });
    const plugin = await engine;
    const renderer = plugin.getMermaid();
    if (renderConfiguration) {
      if (appliedRevision !== renderRevision) {
        renderer.initialize(renderConfiguration);
        appliedRevision = renderRevision;
        appliedLiveSignature = "";
      }
    } else if (typeof document !== "undefined") {
      const liveConfig = readLiveMermaidConfig();
      const signature = JSON.stringify(liveConfig);
      if (appliedLiveSignature !== signature) {
        renderer.initialize(liveConfig);
        appliedLiveSignature = signature;
      }
    }
    return withOffFlowMermaidRender(id, () => renderer.render(id, source));
  },
};

export async function renderMermaidForShare(id: string, source: string) {
  engine ??= import("@streamdown/mermaid")
    .then(({ createMermaidPlugin }) => createMermaidPlugin(options))
    .catch((error: unknown) => {
      engine = undefined
      throw error
    })
  const plugin = await engine
  const renderer = plugin.getMermaid()
  renderer.initialize(
    readLiveMermaidConfig({
      htmlLabels: false,
    }),
  )
  appliedRevision = -1
  appliedLiveSignature = ""
  return withOffFlowMermaidRender(id, () => renderer.render(id, source))
}

export const mermaid: DiagramPlugin = {
  name: "mermaid",
  type: "diagram",
  language: "mermaid",
  getMermaid(config) {
    if (config) instance.initialize(config);
    return instance;
  },
};

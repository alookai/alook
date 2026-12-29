export const MERMAID_SECURE_KEYS = [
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
] as const

export const MERMAID_SECURITY_CONFIG = {
  securityLevel: "strict" as const,
  htmlLabels: false as const,
  secure: [...MERMAID_SECURE_KEYS] as string[],
}

export const ALOOK_DEFAULT_MERMAID_PLUGIN = Symbol.for("alook.defaultMermaidPlugin")

export function isAlookDefaultMermaidPlugin(plugin: object): boolean {
  return ALOOK_DEFAULT_MERMAID_PLUGIN in plugin
}

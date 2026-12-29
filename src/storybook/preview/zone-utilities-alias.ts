import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const previewDir = dirname(fileURLToPath(import.meta.url))
const emptyCssPath = resolve(previewDir, "empty.css").replaceAll("\\", "/")

// Storybook compiles one unified Tailwind v4 `@layer utilities` sheet in
// `preview/styles.css`. Route-level zone utility sheets (`*-utilities.css`)
// must resolve to `preview/empty.css` (preserving Vite query suffixes) so
// non-isolated stories never append a second `@layer utilities` sheet that
// inverts responsive overrides (e.g. `col-start-1` over `sm:col-start-2`).
const ZONE_UTILITIES_CSS_RE = /(?:^|[/\\])[a-z0-9][a-z0-9-]*-utilities\.css$/

export const storybookResolveAliases = [
  { find: "@", replacement: resolve(previewDir, "../../web/src") },
  { find: "@blog", replacement: resolve(previewDir, "../../web/blog/src") },
]

export function stubStorybookZoneUtilitiesPlugin() {
  return {
    name: "alook-storybook-stub-zone-utilities-css",
    enforce: "pre" as const,
    resolveId(id: string, importer?: string) {
      if (importer?.includes("node_modules")) return null
      const queryIndex = id.search(/[?#]/)
      const cleanId = queryIndex === -1 ? id : id.slice(0, queryIndex)
      if (cleanId.includes("node_modules") || !ZONE_UTILITIES_CSS_RE.test(cleanId)) return null
      const suffix = queryIndex === -1 ? "" : id.slice(queryIndex)
      return `${emptyCssPath}${suffix}`
    },
  }
}

import { cjk as baseCjk } from "@streamdown/cjk"
import type { Pluggable } from "unified"

function withDoubleTildeOnly(plugins: Pluggable[]): Pluggable[] {
  // `@streamdown/cjk` registers `remark-cjk-friendly-gfm-strikethrough` in
  // `remarkPluginsAfter` with default `singleTilde: true`, which would override
  // `[remarkGfm, { singleTilde: false }]` unless constrained here too.
  return plugins.map((plugin) => (
    typeof plugin === "function" ? [plugin, { singleTilde: false }] : plugin
  ))
}

const remarkPluginsAfter = withDoubleTildeOnly(baseCjk.remarkPluginsAfter)

export const cjk = {
  ...baseCjk,
  remarkPluginsAfter,
  remarkPlugins: [...baseCjk.remarkPluginsBefore, ...remarkPluginsAfter],
}

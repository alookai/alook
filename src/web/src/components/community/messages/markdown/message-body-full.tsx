import "katex/dist/katex.min.css"
import { mermaid } from "@/lib/streamdown-plugins"
import { cjk, math } from "@/lib/streamdown-remark-plugins"

const fullMessagePlugins = { mermaid, cjk, math }
export default fullMessagePlugins

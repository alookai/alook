const ONE_LINE_COLUMN_MAX_EM = 13

type HastLikeNode = {
  type?: string
  tagName?: string
  value?: string
  children?: HastLikeNode[]
}

function estimateTextEm(text: string): number {
  let width = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    width += code >= 0x1100 ? 1 : 0.55
  }
  return width
}

function extractHastText(node: HastLikeNode): string {
  if (node.type === "text" && typeof node.value === "string") return node.value
  if (node.tagName === "br") return "\n"
  if (!Array.isArray(node.children)) return ""
  return node.children.map(extractHastText).join("")
}

export function classifyInlineTableOneLineColumns(tableNode: HastLikeNode | undefined): number[] {
  if (!tableNode || !Array.isArray(tableNode.children)) return []
  const widestLine: number[] = []
  const sections = tableNode.children.filter(
    (child) => child.tagName === "thead" || child.tagName === "tbody" || child.tagName === "tfoot",
  )
  const rows: HastLikeNode[] = []
  for (const section of sections) {
    if (!Array.isArray(section.children)) continue
    for (const row of section.children) {
      if (row.tagName === "tr") rows.push(row)
    }
  }
  for (const row of rows) {
    if (!Array.isArray(row.children)) continue
    let colIndex = 0
    for (const cell of row.children) {
      if (cell.tagName !== "th" && cell.tagName !== "td") continue
      const text = extractHastText(cell).trim()
      const lineWidth = Math.max(0, ...text.split("\n").map((line) => estimateTextEm(line.trim())))
      widestLine[colIndex] = Math.max(widestLine[colIndex] ?? 0, lineWidth)
      colIndex += 1
    }
  }
  const oneLine: number[] = []
  for (let index = 0; index < widestLine.length; index++) {
    const width = widestLine[index] ?? 0
    if (width > 0 && width <= ONE_LINE_COLUMN_MAX_EM) {
      oneLine.push(index + 1)
    }
  }
  return oneLine
}

import type { ReactNode } from "react"

export function renderHighlightedEntity(
  template: string,
  entity: string,
  asStrong = false,
): ReactNode {
  const [before, after = ""] = template.split("\u0000")
  const highlight = asStrong
    ? <strong className="font-medium text-foreground">{entity}</strong>
    : <span className="font-medium text-foreground">{entity}</span>
  return <>{before}{highlight}{after}</>
}

"use client"

import { community_messages_diagram_loading } from "#paraglide/messages/community_messages_diagram_loading"
import { errors_lazy_target_diagram } from "#paraglide/messages/errors_lazy_target_diagram"
import { Skeleton } from "@/components/ui/skeleton"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"

function MermaidDiagramLoadingFallback() {
  return (
    <div
      data-streamdown="mermaid-block"
      role="status"
      aria-label={community_messages_diagram_loading()}
      aria-busy="true"
      data-share-pending="true"
      className="my-2 flex w-full flex-col items-center justify-center rounded-md border border-border bg-background p-6"
    >
      <span className="sr-only">{community_messages_diagram_loading()}</span>
      <div aria-hidden="true" className="flex w-full max-w-sm flex-col items-center gap-3">
        <Skeleton className="h-9 w-36 rounded-lg" />
        <Skeleton className="h-4 w-0.5 rounded-full" />
        <div className="flex w-full items-center justify-center gap-4">
          <Skeleton className="h-10 w-28 rounded-lg" />
          <Skeleton className="h-10 w-28 rounded-lg" />
        </div>
        <Skeleton className="h-4 w-0.5 rounded-full" />
        <Skeleton className="h-9 w-40 rounded-lg" />
      </div>
    </div>
  )
}

const mermaidDiagramBlockLazy = createPreloadableLazy(
  () => import("./mermaid-diagram-block").then((mod) => mod.MermaidDiagramBlock),
  () => <MermaidDiagramLoadingFallback />,
  { stage: "diagram", displayLabel: errors_lazy_target_diagram },
)

export const LazyMermaidDiagramBlock = mermaidDiagramBlockLazy.Component

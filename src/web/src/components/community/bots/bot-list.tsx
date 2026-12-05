"use client"

import { useRef } from "react"
import { useSkeletonRevealMotion } from "@/hooks/use-surface-continuity-motion"
import { useBotListController } from "./bot-list-controller"
import { renderBotListView } from "./bot-list-view"
import type { BotListProps } from "./bot-list-types"

export function BotList({ onBack }: BotListProps = {}) {
  const controller = useBotListController()
  const contentRef = useRef<HTMLDivElement>(null)
  useSkeletonRevealMotion({ ref: contentRef, loading: controller.isLoading && controller.bots.length === 0 })
  return (
    <div ref={contentRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {renderBotListView({ onBack }, controller)}
    </div>
  )
}

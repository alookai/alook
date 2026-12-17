"use client"

import { startTransition, useCallback, useEffect, useState } from "react"
import type { DocNode } from "@alook/shared/doc-markdown-ast"

export const INITIAL_DOC_BLOCK_BATCH = 28

export function useProgressiveDocReveal(doc: DocNode, totalBlocks: number) {
  const [expandedDoc, setExpandedDoc] = useState<DocNode | null>(
    () => (totalBlocks <= INITIAL_DOC_BLOCK_BATCH ? doc : null),
  )
  const fullyRendered = totalBlocks <= INITIAL_DOC_BLOCK_BATCH || expandedDoc === doc

  useEffect(() => {
    if (totalBlocks <= INITIAL_DOC_BLOCK_BATCH || expandedDoc === doc) return
    let rafId: number | null = null
    const revealAll = () => {
      startTransition(() => {
        setExpandedDoc(doc)
      })
    }
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(revealAll)
      return () => {
        if (rafId !== null) cancelAnimationFrame(rafId)
      }
    }
    revealAll()
  }, [doc, expandedDoc, totalBlocks])

  const revealNow = useCallback(() => {
    setExpandedDoc(doc)
  }, [doc])

  return { fullyRendered, revealNow }
}

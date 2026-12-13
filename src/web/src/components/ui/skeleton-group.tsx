"use client"

import type { ComponentProps } from "react"
import { useSkeletonGroupRef } from "@/hooks/use-skeleton-group"

function SkeletonGroup({ ref, ...props }: ComponentProps<"div">) {
  const groupRef = useSkeletonGroupRef(ref)
  return (
    <div
      data-slot="skeleton-group"
      {...props}
      data-skeleton-group=""
      ref={groupRef}
    />
  )
}

export { SkeletonGroup }

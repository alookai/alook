"use client"

import * as React from "react"

export type PopoverLayer = "floating" | "shell"

const PopoverLayerContext = React.createContext<PopoverLayer>("floating")

export function PopoverLayerProvider({
  value,
  children,
}: {
  value: PopoverLayer
  children: React.ReactNode
}) {
  return (
    <PopoverLayerContext.Provider value={value}>
      {children}
    </PopoverLayerContext.Provider>
  )
}

export function usePopoverLayer(): PopoverLayer {
  return React.useContext(PopoverLayerContext)
}

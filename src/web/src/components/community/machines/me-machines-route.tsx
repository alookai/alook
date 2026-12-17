"use client"

import { MachineList } from "@/components/community/machines/machine-list"
import { useUiHandlers } from "@/stores/community"

export default function MeMachinesPage() {
  const uiHandlers = useUiHandlers()
  return (
    <MachineList
      onBack={() => uiHandlers.goBackMobile?.()}
    />
  )
}

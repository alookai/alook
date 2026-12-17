export function hasOtherOpenDialogInDocument(ownMarkers: readonly string[]): boolean {
  if (typeof document === "undefined") return false
  const overlays = document.querySelectorAll(
    '[data-slot="dialog-content"], [data-slot="alert-dialog-content"], [data-slot="sheet-content"]',
  )
  for (const overlay of overlays) {
    const marker = overlay.getAttribute("data-alook")
    if (marker && ownMarkers.includes(marker)) continue
    if (overlay.hasAttribute("data-closed")) continue
    return true
  }
  return false
}

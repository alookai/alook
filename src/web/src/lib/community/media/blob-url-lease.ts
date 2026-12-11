const activeLeases = new Map<string, number>()
const pendingRevokes = new Set<string>()

export function retainBlobUrl(url: string | undefined): () => void {
  if (!url || !url.startsWith("blob:")) return () => {}
  activeLeases.set(url, (activeLeases.get(url) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const next = (activeLeases.get(url) ?? 1) - 1
    if (next > 0) {
      activeLeases.set(url, next)
      return
    }
    activeLeases.delete(url)
    if (pendingRevokes.delete(url)) {
      URL.revokeObjectURL(url)
    }
  }
}

export function scheduleBlobUrlRevoke(url: string): void {
  if (!url.startsWith("blob:")) {
    URL.revokeObjectURL(url)
    return
  }
  if ((activeLeases.get(url) ?? 0) > 0) {
    pendingRevokes.add(url)
    return
  }
  URL.revokeObjectURL(url)
}

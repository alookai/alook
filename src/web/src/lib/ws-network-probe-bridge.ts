export type WsNetworkProbeTriggerSource = "native" | "browser" | "mutation_timeout"

type ActiveWsNetworkProbe = (source: WsNetworkProbeTriggerSource) => void

let activeProbe: ActiveWsNetworkProbe | null = null

export function registerActiveUserWsNetworkProbe(probe: ActiveWsNetworkProbe): () => void {
  activeProbe = probe
  return () => {
    if (activeProbe === probe) activeProbe = null
  }
}

export function triggerActiveUserWsNetworkProbe(source: WsNetworkProbeTriggerSource): void {
  if (typeof document !== "undefined" && document.visibilityState !== "visible") return
  activeProbe?.(source)
}

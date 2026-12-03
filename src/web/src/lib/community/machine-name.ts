export function machineName(m?: {
  nickname?: string | null
  displayName?: string | null
  hostname?: string | null
} | null): string {
  return m?.nickname?.trim() || m?.displayName?.trim() || m?.hostname?.trim() || "Unnamed machine"
}

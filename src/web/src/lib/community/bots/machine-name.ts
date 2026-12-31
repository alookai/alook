import { community_bots_machine_unnamed } from "#paraglide/messages/community_bots_machine_unnamed"

export function machineName(m?: {
  displayName?: string | null
  hostname?: string | null
} | null): string {
  return m?.displayName?.trim() || m?.hostname?.trim() || community_bots_machine_unnamed()
}

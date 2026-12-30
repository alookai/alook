import { community_settings_slug_invalid } from "#paraglide/messages/community_settings_slug_invalid"
import { community_settings_slug_will_save_prefix } from "#paraglide/messages/community_settings_slug_will_save_prefix"
import type { SlugPreview } from "@/lib/community/channels/slug-preview"

export function SlugHint({ slug, invalid, changed }: SlugPreview) {
  if (invalid) {
    return (
      <p className="mt-1.5 text-xs text-destructive">
        {community_settings_slug_invalid()}
      </p>
    )
  }
  if (!changed) return null
  return (
    <p className="mt-1.5 text-xs text-muted-foreground">
      {community_settings_slug_will_save_prefix()}
      <span className="font-medium text-foreground">{slug}</span>
    </p>
  )
}

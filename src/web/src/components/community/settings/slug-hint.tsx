import type { SlugPreview } from "@/lib/community/channels/slug-preview"

export function SlugHint({ slug, invalid, changed }: SlugPreview) {
  if (invalid) {
    return (
      <p className="mt-1.5 text-xs text-destructive">
        Include at least one letter or number (spaces, -, /, and # alone can&apos;t be saved).
      </p>
    )
  }
  if (!changed) return null
  return (
    <p className="mt-1.5 text-xs text-muted-foreground">
      Will be saved as <span className="font-medium text-foreground">{slug}</span>
    </p>
  )
}

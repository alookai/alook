"use client"

import * as m from "#paraglide/messages"
import { Button } from "@/components/ui/button"
import { LandingShellMotion } from "@/components/home/landing-shell-motion"
import type { LandingScene } from "@/components/home/landing-shell-motion-timeline"
import galleryStyles from "@/components/home/landing-shell-motion.module.css"
import { useSignInGallery } from "@/hooks/use-sign-in-gallery"

const galleryScenes: readonly { scene: LandingScene; label: string; description: string }[] = [
  {
    scene: "server",
    label: m.auth_gallery_server_label(),
    description: m.auth_gallery_server_description(),
  },
  {
    scene: "spaces",
    label: m.auth_gallery_spaces_label(),
    description: m.auth_gallery_spaces_description(),
  },
  {
    scene: "machine",
    label: m.auth_gallery_machine_label(),
    description: m.auth_gallery_machine_description(),
  },
  {
    scene: "provider",
    label: m.auth_gallery_provider_label(),
    description: m.auth_gallery_provider_description(),
  },
]

export function SignInProductGallery() {
  const { active, setActive } = useSignInGallery(galleryScenes)
  const activeScene = galleryScenes[active]

  return (
    <div className={`${galleryStyles.galleryContainer} flex h-full min-h-0 flex-col items-center justify-center p-4 lg:p-8`}>
      <div
        className={`${galleryStyles.galleryFrame} w-full bg-background ring-1 ring-border/60 shadow-lg`}
        role="img"
        aria-label={activeScene.label}
      >
        <LandingShellMotion
          key={activeScene.scene}
          scene={activeScene.scene}
        />
      </div>
      <div className={`${galleryStyles.galleryFooter} mt-4`}>
        <div aria-live="polite">
          <p className="font-mono text-xs font-medium uppercase tracking-widest text-muted-foreground">
            {String(active + 1).padStart(2, "0")} / {String(galleryScenes.length).padStart(2, "0")}
          </p>
          <p className="mt-1 text-sm font-medium text-foreground">
            {activeScene.label}
          </p>
          <p className="mt-0.5 max-w-lg text-xs leading-relaxed text-muted-foreground">
            {activeScene.description}
          </p>
        </div>
        <div className={galleryStyles.gallerySwitcher} aria-label={m.auth_gallery_aria()}>
          {galleryScenes.map((item, i) => (
            <Button variant="ghost" size="icon"
              key={item.scene}
              onClick={() => setActive(i)}
              className="grid size-8 place-items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={m.auth_gallery_show_aria({ label: item.label })}
              aria-pressed={i === active}
            >
              <span
                className="h-1.5 rounded-full transition duration-300"
                style={{
                  width: i === active ? 16 : 6,
                  backgroundColor: i === active
                    ? "var(--foreground)"
                    : "var(--muted-foreground)",
                  opacity: i === active ? 1 : 0.3,
                }}
              />
            </Button>
          ))}
        </div>
      </div>
    </div>
  )
}

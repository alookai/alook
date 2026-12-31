"use client"

import { auth_gallery_aria } from "#paraglide/messages/auth_gallery_aria"
import { auth_gallery_machine_description } from "#paraglide/messages/auth_gallery_machine_description"
import { auth_gallery_machine_label } from "#paraglide/messages/auth_gallery_machine_label"
import { auth_gallery_provider_description } from "#paraglide/messages/auth_gallery_provider_description"
import { auth_gallery_provider_label } from "#paraglide/messages/auth_gallery_provider_label"
import { auth_gallery_server_description } from "#paraglide/messages/auth_gallery_server_description"
import { auth_gallery_server_label } from "#paraglide/messages/auth_gallery_server_label"
import { auth_gallery_show_aria } from "#paraglide/messages/auth_gallery_show_aria"
import { auth_gallery_spaces_description } from "#paraglide/messages/auth_gallery_spaces_description"
import { home_gallery_spaces } from "#paraglide/messages/home_gallery_spaces"
import { Button } from "@/components/ui/button"
import { LandingShellMotion } from "@/components/home/landing-shell-motion"
import type { LandingScene } from "@/components/home/landing-shell-motion-timeline"
import galleryStyles from "@/components/home/landing-shell-motion.module.css"
import { useSignInGallery } from "@/hooks/use-sign-in-gallery"

const galleryScenes: readonly { scene: LandingScene; label: string; description: string }[] = [
  {
    scene: "server",
    get label() { return auth_gallery_server_label() },
    get description() { return auth_gallery_server_description() },
  },
  {
    scene: "spaces",
    get label() { return home_gallery_spaces() },
    get description() { return auth_gallery_spaces_description() },
  },
  {
    scene: "machine",
    get label() { return auth_gallery_machine_label() },
    get description() { return auth_gallery_machine_description() },
  },
  {
    scene: "provider",
    get label() { return auth_gallery_provider_label() },
    get description() { return auth_gallery_provider_description() },
  },
]

export function SignInProductGallery() {
  const { active, setActive } = useSignInGallery(galleryScenes)
  const activeScene = galleryScenes[active]

  return (
    <div className={`${galleryStyles.galleryContainer} flex h-full min-h-0 flex-col items-center justify-center p-4 lg:p-8`}>
      <div
        className={`${galleryStyles.galleryFrame} w-full ring-1 ring-border/60 shadow-lg`}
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
        <div className={galleryStyles.gallerySwitcher} aria-label={auth_gallery_aria()}>
          {galleryScenes.map((item, i) => (
            <Button variant="ghost" size="icon"
              key={item.scene}
              onClick={() => setActive(i)}
              className="grid size-8 place-items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={auth_gallery_show_aria({ label: item.label })}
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

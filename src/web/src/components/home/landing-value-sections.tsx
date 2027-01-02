"use client"

import * as m from "#paraglide/messages"
import { ZoneLink } from "@/components/layout/public-layout"
import { buttonVariants } from "@/components/ui/button"
import { HandAccent } from "@/components/brand/hand-accent"
import { PaperSticker } from "@/components/brand/paper-sticker"
import { trackLandingCtaClicked } from "@/lib/analytics"
import { publicTid } from "@/lib/public-testids"
import { cn } from "@/lib/utils"
import { DocumentNavigationLink } from "./document-navigation-link"
import { LANDING_VALUES, type LandingValue } from "./landing-content"
import styles from "./landing-value-sections.module.css"

const STICKER_TINTS = ["#f2e6cc", "#d9e6f7", "#e5eec8"] as const
const STICKER_TILTS = [2.2, -1.8, 1.6] as const

function Title({ value }: { value: LandingValue }) {
  const at = value.title.lastIndexOf(value.accent)
  if (at < 0) return <h2>{value.title}</h2>
  return <h2>{value.title.slice(0, at)}<HandAccent>{value.accent}</HandAccent>{value.title.slice(at + value.accent.length)}</h2>
}

function BulletText({
  text,
  links,
}: {
  text: string
  links?: LandingValue["bulletLinks"]
}) {
  const match = links?.find((link) => text.includes(link.label))
  if (!match) return text
  const at = text.indexOf(match.label)
  return (
    <>
      {text.slice(0, at)}
      <ZoneLink
        zone="main"
        href={match.href}
        className="underline decoration-current/40 underline-offset-4 hover:decoration-current focus-visible:rounded-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        {match.label}
      </ZoneLink>
      {text.slice(at + match.label.length)}
    </>
  )
}

export function LandingValueSections({
  isLoggedIn,
  values = LANDING_VALUES,
}: {
  isLoggedIn: boolean
  values?: readonly LandingValue[]
}) {
  return (
    <section id="value" className={styles.section} aria-label={m.home_value_section_aria()} data-testid="landing-value">
      {values.map((value, index) => (
        <article key={value.id} className={styles.row} data-testid={`landing-value-${value.id}`}>
          <div className={styles.copy}>
            <Title value={value} />
            <p className={styles.description}>{value.description}</p>
            <ul className={styles.bullets}>
              {value.bullets.map((bullet) => (
                <li key={bullet}>
                  <BulletText text={bullet} links={value.bulletLinks} />
                </li>
              ))}
            </ul>
            <DocumentNavigationLink href={isLoggedIn ? "/c/me" : "/sign-in"} data-variant="default" className={cn(buttonVariants({ size: "lg" }), "mt-8")}
              data-testid={publicTid.landingSectionCta(value.id)}
              onClick={event => trackLandingCtaClicked({ cta_name: `value_${value.id}_${isLoggedIn ? "open_app" : "get_started"}` }, event)}>{value.cta}</DocumentNavigationLink>
          </div>
          <PaperSticker className={styles.art} tilt={STICKER_TILTS[index % STICKER_TILTS.length]} tint={STICKER_TINTS[index % STICKER_TINTS.length]}>
            <img src={value.image.src} alt={value.image.alt} width={1120} height={800} loading="lazy" decoding="async" />
          </PaperSticker>
        </article>
      ))}
    </section>
  )
}

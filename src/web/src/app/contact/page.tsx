import * as m from "#paraglide/messages"
import { DISCORD_INVITE_URL } from "@/lib/discord-invite"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import Image from "next/image"
import { ArrowUpRight, Mail } from "@/components/icons/lucide";
import { SiDiscord, SiX } from "@icons-pack/react-simple-icons"
import { PublicSiteHeader } from "@/components/home/public-site-header"
import { LandingFooter } from "@/components/home/landing-footer"
import landing from "@/components/home/landing-page.module.css"
import styles from "./contact.module.css"
import { HandAccent } from "@/components/brand/hand-accent"

export const metadata = buildPublicPageMetadata({
  title: m.contact_meta_title(),
  description: m.contact_meta_description(),
  path: "/contact",
})

const contacts = [
  { icon: Mail, label: m.common_email(), text: "gus@alook.ai", href: "mailto:gus@alook.ai" },
  { icon: SiX, label: "X", text: "@im_gusye", href: "https://x.com/im_gusye" },
]

export default function ContactPage() {
  return (
    <div className={`landing ${landing.page} ${styles.page}`}>
      <PublicSiteHeader currentPath="/contact" />
      <main className={styles.main}>
        <section
          data-slot="landing-closing"
          className={`${landing.closingCta} ${styles.sheet}`}
          aria-labelledby="contact-heading"
        >
          <p className={styles.kicker}>{m.contact_kicker()}</p>
          <h1 id="contact-heading">
            {m.contact_heading_prefix()}
            <HandAccent>{m.contact_heading_accent()}</HandAccent>
          </h1>
          <div className={styles.groups}>
            <section aria-labelledby="gus-heading">
              <div className={styles.identity}>
                <span className={styles.avatar}>
                  <Image
                    src="/contact/gus-photo.jpeg"
                    alt={m.contact_founder_name()}
                    width={128}
                    height={128}
                  />
                </span>
                <div>
                  <h2 id="gus-heading">{m.contact_founder_name()}</h2>
                  <p className={styles.role}>{m.contact_founder_role()}</p>
                </div>
              </div>
              <ul className={styles.contacts}>
                {contacts.map(({ icon: Icon, label, text, href }) => (
                  <li key={label}>
                    <a href={href} className={styles.contact}>
                      <span className={styles.label}><Icon size={16} aria-hidden="true" />{label}</span>
                      <span className={styles.value} translate="no">{text}</span>
                      <span className={styles.arrowKeycap} aria-hidden="true">
                        <ArrowUpRight size={16} />
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            </section>
            <section className={styles.community} aria-labelledby="community-heading">
              <h2 id="community-heading">{m.contact_community_heading()}</h2>
              <a href="https://alook.ai/c/invite/nC7ax53lwm" className={styles.communityLink}>
                <Image src="/favicon.ico" alt="" width={20} height={20} />
                <span>{m.contact_community_support()}</span>
                <span className={styles.arrowKeycap} aria-hidden="true">
                  <ArrowUpRight size={16} />
                </span>
              </a>
              <a href={DISCORD_INVITE_URL} className={styles.communityLink}>
                <SiDiscord size={20} aria-hidden="true" /><span translate="no">Discord</span>
                <span className={styles.arrowKeycap} aria-hidden="true">
                  <ArrowUpRight size={16} />
                </span>
              </a>
            </section>
          </div>
        </section>
      </main>
      <LandingFooter />
    </div>
  )
}

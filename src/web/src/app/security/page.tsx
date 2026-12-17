import Link from "next/link"
import {
  ArrowUpRight,
  Code2,
  EyeOff,
  KeyRound,
  Laptop,
  Lock,
  MessagesSquare,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react"
import { HandAccent } from "@/components/brand/hand-accent"
import { GithubOutboundLink } from "@/components/layout/github-outbound-link"
import { LandingFooter } from "@/components/home/landing-footer"
import { PublicSiteHeader } from "@/components/home/public-site-header"
import landing from "@/components/home/landing-page.module.css"
import {
  buildBreadcrumbSchema,
  buildFaqSchema,
  serializeJsonLd,
} from "@/lib/seo/json-ld"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import { CopyCommandBar } from "./copy-command-bar"
import {
  EVERYDAY_PROTECTIONS,
  LOCAL_BOUNDARY_POINTS,
  PRIVACY_FILTER_STEPS,
  SECURITY_DESCRIPTION,
  SECURITY_FAQS,
  SECURITY_HERO_SUBLINE,
  SELF_HOST_COMMANDS,
  SHARED_BOUNDARY_POINTS,
  type ProtectionItem,
} from "./security-content"
import styles from "./security.module.css"

export const metadata = buildPublicPageMetadata({
  title: "Security & Self-Hosting — Alook",
  description: SECURITY_DESCRIPTION,
  path: "/security",
  alternateTypes: { "text/markdown": "/security.md" },
})

const PROTECTION_ICONS: Record<ProtectionItem["id"], typeof Lock> = {
  rooms: Lock,
  "hidden-bots": EyeOff,
  "local-logins": KeyRound,
  "open-source": Code2,
}

const SECURITY_SCHEMA_JSON = serializeJsonLd({
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "WebPage",
      name: "Security & Self-Hosting — Alook",
      url: "https://alook.ai/security",
      description: SECURITY_DESCRIPTION,
    },
    buildBreadcrumbSchema([
      { name: "Home", item: "https://alook.ai/" },
      { name: "Security & Self-Hosting", item: "https://alook.ai/security" },
    ]),
    buildFaqSchema(SECURITY_FAQS),
  ],
})

export default function SecurityPage() {
  return (
    <div className={`landing ${landing.page} ${styles.page}`}>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: SECURITY_SCHEMA_JSON }}
      />
      <PublicSiteHeader currentPath="/security" />

      <main>
        <div className={styles.heroBand}>
          <header className={styles.hero}>
            <p className={styles.eyebrow}>Security &amp; Privacy</p>
            <h1>
              Your files stay on your <HandAccent>computer</HandAccent>
            </h1>
            <p className={styles.subline}>{SECURITY_HERO_SUBLINE}</p>
            <div className={styles.heroLinks}>
              <GithubOutboundLink
                surface="landing"
                target="_blank"
                rel="noopener noreferrer"
                className={styles.heroLink}
              >
                Read the code on GitHub
                <ArrowUpRight className="size-4" aria-hidden="true" />
              </GithubOutboundLink>
              <Link href="/privacy" className={styles.heroLink}>
                Privacy Policy
                <ArrowUpRight className="size-4" aria-hidden="true" />
              </Link>
            </div>
          </header>
        </div>

        <div className={styles.editorialBody}>
          <div className={styles.container}>
            <section className={styles.section} aria-labelledby="boundary-heading">
              <div className={styles.sectionHeader}>
                <h2 id="boundary-heading">
                  What stays on your computer vs. what enters the room
                </h2>
                <p className={styles.sectionLead}>
                  Your AI runs on your own machine using your own account. Alook only carries the chat — never your hard drive.
                </p>
              </div>

              <div className={styles.boundarySplit}>
                <div className={`${styles.boundaryCol} ${styles.boundaryColLocal}`}>
                  <div className={styles.boundaryColHead}>
                    <div>
                      <div className={styles.boundaryColTitleGroup}>
                        <Laptop className={styles.boundaryIconLocal} aria-hidden="true" />
                        <h3>Stays on your computer</h3>
                      </div>
                      <p className={styles.boundaryColTag}>Never uploaded automatically</p>
                    </div>
                  </div>
                  <ul className={styles.boundaryList}>
                    {LOCAL_BOUNDARY_POINTS.map((point) => (
                      <li key={point.label} className={styles.boundaryRow}>
                        <p className={styles.boundaryRowLabel}>
                          <span className={styles.boundaryMarkerLocal} aria-hidden="true" />
                          <span>{point.label}</span>
                        </p>
                        <p className={styles.boundaryRowDetail}>{point.detail}</p>
                      </li>
                    ))}
                  </ul>
                </div>

                <div className={`${styles.boundaryCol} ${styles.boundaryColShared}`}>
                  <div className={styles.boundaryColHead}>
                    <div>
                      <div className={styles.boundaryColTitleGroup}>
                        <MessagesSquare className={styles.boundaryIconShared} aria-hidden="true" />
                        <h3>Shared in the room</h3>
                      </div>
                      <p className={styles.boundaryColTag}>Only with people you invite</p>
                    </div>
                  </div>
                  <ul className={styles.boundaryList}>
                    {SHARED_BOUNDARY_POINTS.map((point) => (
                      <li key={point.label} className={styles.boundaryRow}>
                        <p className={styles.boundaryRowLabel}>
                          <span className={styles.boundaryMarkerShared} aria-hidden="true" />
                          <span>{point.label}</span>
                        </p>
                        <p className={styles.boundaryRowDetail}>{point.detail}</p>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            </section>

            <section className={styles.section} aria-labelledby="filter-heading">
              <div className={styles.sectionHeader}>
                <h2 id="filter-heading">
                  Local privacy filter catches leaks before they send
                </h2>
                <p className={styles.sectionLead}>
                  Turn on starter presets or add your own blocked words in <strong>Home → Privacy</strong>. Every outgoing bot reply is checked on your computer before upload.
                </p>
              </div>

              <div className={styles.filterLayout}>
                <ol className={styles.stepList}>
                  {PRIVACY_FILTER_STEPS.map(({ step, title, body }) => (
                    <li key={step} className={styles.stepRow}>
                      <span className={styles.stepIndex} aria-hidden="true">{step}</span>
                      <div className={styles.stepBody}>
                        <h3>{title}</h3>
                        <p>{body}</p>
                      </div>
                    </li>
                  ))}
                </ol>

                <figure
                  className={styles.filterSpecimen}
                  aria-label="Example showing a bot draft containing a phone number and API key blocked locally before reaching a shared channel"
                >
                  <div className={styles.specimenBar}>
                    <span className={styles.specimenBarTitle}>
                      <Laptop className="size-3.5" aria-hidden="true" />
                      <span>On your computer</span>
                    </span>
                    <span>Local privacy filter</span>
                  </div>
                  <div className={styles.specimenBody}>
                    <div className={styles.specimenDraftMeta}>
                      <span>Outgoing bot draft</span>
                      <span>To #client-updates</span>
                    </div>
                    <p className={styles.specimenDraftText}>
                      Invoice ready — billing contact{" "}
                      <span className={styles.specimenFlagged}>415-555-0194</span>{" "}
                      and staging key{" "}
                      <span className={styles.specimenFlagged}>sk-ant-api03-••••</span>
                    </p>
                    <div className={styles.specimenVerdict}>
                      <ShieldAlert className={styles.specimenVerdictIcon} aria-hidden="true" />
                      <div>
                        <p className={styles.specimenVerdictTitle}>
                          Blocked locally — message was not sent
                        </p>
                        <p className={styles.specimenVerdictDetail}>
                          Matched Phone &amp; Email and API Keys &amp; Tokens. Stopped on your machine before anything reached the room.
                        </p>
                      </div>
                    </div>
                  </div>
                  <figcaption className={styles.specimenFoot}>
                    <span>Rules live only on your computer</span>
                    <span className={styles.specimenSafeTag}>
                      <ShieldCheck className="size-3.5" aria-hidden="true" />
                      <span>0 secrets uploaded</span>
                    </span>
                  </figcaption>
                </figure>
              </div>
            </section>

            <section className={styles.section} aria-labelledby="protections-heading">
              <div className={styles.sectionHeader}>
                <h2 id="protections-heading">
                  Built so you can invite clients and teammates safely
                </h2>
                <p className={styles.sectionLead}>
                  Everyday defaults that keep your shared rooms focused and your computer under your control.
                </p>
              </div>

              <div className={styles.protectionsGrid}>
                {EVERYDAY_PROTECTIONS.map(({ id, title, body }) => {
                  const Icon = PROTECTION_ICONS[id]
                  return (
                    <article key={id} className={styles.protectionCell}>
                      <div className={styles.protectionHead}>
                        <Icon className={styles.protectionIcon} aria-hidden="true" />
                        <h3>{title}</h3>
                      </div>
                      <p>{body}</p>
                    </article>
                  )
                })}
              </div>
            </section>

            <section className={styles.section} aria-labelledby="faq-heading">
              <div className={styles.faqLayout}>
                <div className={styles.faqIntro}>
                  <h2 id="faq-heading">
                    Questions, <HandAccent>answered</HandAccent>
                  </h2>
                  <p>
                    Straight answers on what stays local, how teammates join, and how self-hosting works.
                  </p>
                </div>

                <div className={styles.faqList}>
                  {SECURITY_FAQS.map(({ question, answer }, index) => (
                    <details key={question} className={styles.faqItem} open={index < 2}>
                      <summary>
                        <span>{question}</span>
                        <span className={styles.faqMarker} aria-hidden="true" />
                      </summary>
                      <p className={styles.faqAnswer}>{answer}</p>
                    </details>
                  ))}
                </div>
              </div>
            </section>

            <section className={styles.section} aria-labelledby="self-host-heading">
              <div className={styles.sectionHeader}>
                <h2 id="self-host-heading">
                  Want everything on your own server? Self-host in one command
                </h2>
                <p className={styles.sectionLead}>
                  If your team needs all messages and data to stay inside your own network, run the full open-source Alook stack with <strong>Node.js 22.12+</strong>.
                </p>
              </div>

              <CopyCommandBar
                command="npx @alook/app onboard"
                hint="opens http://localhost:15210"
              />

              <dl className={styles.commandList}>
                {SELF_HOST_COMMANDS.map(({ command, detail }) => (
                  <div key={command} className={styles.commandRow}>
                    <dt>
                      <code>{command}</code>
                    </dt>
                    <dd>{detail}</dd>
                  </div>
                ))}
              </dl>

              <div className={styles.selfHostFooter}>
                <span>Prefer hosted rooms?</span>
                <Link href="/pricing" className={styles.inlineLink}>
                  Compare plans
                </Link>
                <span aria-hidden="true">·</span>
                <Link href="/contact" className={styles.inlineLink}>
                  Ask a security question
                </Link>
              </div>
            </section>
          </div>
        </div>
      </main>

      <LandingFooter />
    </div>
  )
}

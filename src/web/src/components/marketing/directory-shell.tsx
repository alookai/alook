import type { ReactNode } from "react"
import Link from "next/link"
import { ChevronRight } from "@/components/icons/lucide"
import { LandingFooter } from "@/components/home/landing-footer"
import landing from "@/components/home/landing-page.module.css"
import { PublicSiteHeader } from "@/components/home/public-site-header"
import { Badge } from "@/components/ui/badge"
import { Card } from "@/components/ui/card"
import styles from "./directory-pages.module.css"

export function serializeJsonLd(schema: unknown): string {
  return JSON.stringify(schema).replace(/</g, "\\u003c")
}

export function buildBreadcrumbSchema(items: ReadonlyArray<{ name: string; item: string }>) {
  return {
    "@type": "BreadcrumbList",
    itemListElement: items.map((entry, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: entry.name,
      item: entry.item,
    })),
  }
}

export function buildFaqSchema(faqs: ReadonlyArray<{ question: string; answer: string }>) {
  return {
    "@type": "FAQPage",
    mainEntity: faqs.map(({ question, answer }) => ({
      "@type": "Question",
      name: question,
      acceptedAnswer: {
        "@type": "Answer",
        text: answer,
      },
    })),
  }
}

export function DirectoryPageShell({
  currentPath,
  schemaJson,
  children,
}: {
  currentPath: "/agents" | "/compare"
  schemaJson: string
  children: ReactNode
}) {
  return (
    <div className={`landing ${landing.page} ${styles.page}`}>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: schemaJson }}
      />
      <PublicSiteHeader currentPath={currentPath} />
      <main>{children}</main>
      <LandingFooter />
    </div>
  )
}

export function DirectoryBreadcrumb({
  sectionLabel,
  sectionHref,
  currentLabel,
}: {
  sectionLabel: string
  sectionHref: string
  currentLabel: string
}) {
  return (
    <nav aria-label="Breadcrumb" className={`${styles.container} ${styles.breadcrumb}`}>
      <Link href="/">Home</Link>
      <ChevronRight size={14} aria-hidden="true" />
      <Link href={sectionHref}>{sectionLabel}</Link>
      <ChevronRight size={14} aria-hidden="true" />
      <span aria-current="page">{currentLabel}</span>
    </nav>
  )
}

export function DirectoryFaqSection({
  headingId,
  heading,
  faqs,
  muted = false,
  afterCard,
}: {
  headingId: string
  heading: ReactNode
  faqs: ReadonlyArray<{ question: string; answer: string }>
  muted?: boolean
  afterCard?: ReactNode
}) {
  return (
    <section
      className={muted ? `${styles.band} ${styles.bandMuted}` : styles.band}
      aria-labelledby={headingId}
    >
      <div className={styles.container}>
        <div className={styles.sectionIntro}>
          <p className={styles.eyebrow}>FAQ</p>
          <h2 id={headingId}>{heading}</h2>
        </div>

        <Card className={styles.faqCard}>
          {faqs.map((item, index) => (
            <details key={item.question} className={styles.faqItem} open={index < 2}>
              <summary>
                <span>{item.question}</span>
                <span className={styles.faqMarker} aria-hidden="true" />
              </summary>
              <p className={styles.faqAnswer}>{item.answer}</p>
            </details>
          ))}
        </Card>

        {afterCard}
      </div>
    </section>
  )
}

export function DirectoryClosingCta({
  ariaLabel,
  badge,
  heading,
  description,
  actions,
  art,
}: {
  ariaLabel: string
  badge: string
  heading: ReactNode
  description: string
  actions: ReactNode
  art: ReactNode
}) {
  return (
    <section className={`${styles.container} ${styles.closingWrap}`} aria-label={ariaLabel}>
      <Card surface="sticker" className={styles.closingCard}>
        <div className={styles.closingInner}>
          <div className={styles.closingCopy}>
            <Badge variant="secondary" className="h-auto px-2.5 py-0.5 text-xs" style={{ rotate: "-1.5deg" }}>
              {badge}
            </Badge>
            <h2>{heading}</h2>
            <p>{description}</p>
            <div className={styles.heroActions}>{actions}</div>
          </div>
          <div className={styles.closingArt} aria-hidden="true">
            {art}
          </div>
        </div>
      </Card>
    </section>
  )
}

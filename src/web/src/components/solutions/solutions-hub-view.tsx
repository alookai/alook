import * as m from "#paraglide/messages"
import { ArrowRight, Bot, Hash, MessagesSquare, Repeat2, Sparkles, Users } from "lucide-react"
import { HandAccent } from "@/components/brand/hand-accent"
import { DocumentNavigationLink } from "@/components/home/document-navigation-link"
import { ZoneLink } from "@/components/layout/public-layout"
import {
  buildBreadcrumbSchema,
  DirectoryClosingCta,
  DirectoryPageShell,
  serializeJsonLd,
} from "@/components/marketing/directory-shell"
import shared from "@/components/marketing/directory-pages.module.css"
import { Badge } from "@/components/ui/badge"
import { buttonVariants } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import {
  localizePublicUrl,
  toBcp47LangTag,
  type PublicLocale,
} from "@/lib/i18n/public-routes"
import { buildHomeBreadcrumbItem } from "@/lib/seo/json-ld"
import { getAllSolutionCards } from "@/lib/solutions"
import { cn } from "@/lib/utils"
import { SolutionsClickTracker } from "./solutions-click-tracker"

const SOLUTION_ICONS = {
  users: Users,
  messages: MessagesSquare,
  sparkles: Sparkles,
  bot: Bot,
  hash: Hash,
  repeat: Repeat2,
} as const

function buildSolutionsSchema(locale: PublicLocale): string {
  const solutionsUrl = localizePublicUrl("/solutions", locale)
  const itemListElement = getAllSolutionCards().map((item, i) => ({
    "@type": "ListItem",
    position: i + 1,
    name: item.title,
    url: localizePublicUrl(item.href, locale),
  }))
  return serializeJsonLd({
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "CollectionPage",
        name: m.seo_solutions_schema_name(),
        url: solutionsUrl,
        description: m.seo_solutions_meta_desc(),
        inLanguage: toBcp47LangTag(locale),
      },
      { "@type": "ItemList", itemListElement },
      buildBreadcrumbSchema([
        { name: m.seo_home_breadcrumb(), item: buildHomeBreadcrumbItem(locale) },
        { name: m.nav_footer_col_solutions(), item: solutionsUrl },
      ]),
    ],
  })
}

export function SolutionsHubView({ locale = "en" }: { locale?: PublicLocale } = {}) {
  const cards = getAllSolutionCards()
  const exploreItems = [
    { href: "/compare", title: m.nav_compare(), crossZone: false },
    { href: "/agents", title: m.nav_agents(), crossZone: false },
    { href: "/usecases", title: m.nav_use_cases(), crossZone: true },
  ] as const
  const pillClass = cn(
    buttonVariants({ variant: "secondary", size: "sm" }),
    "gap-1.5 rounded-full px-4 text-xs font-medium",
  )
  const closingHeading = (
    <>
      {m.seo_solutions_closing_heading_prefix()}
      <HandAccent>{m.seo_solutions_closing_heading_accent()}</HandAccent>
    </>
  )

  return (
    <DirectoryPageShell currentPath="/solutions" schemaJson={buildSolutionsSchema(locale)}>
      <SolutionsClickTracker>
        <div className={cn(shared.container, "py-8")}>
          <header className="mb-6" aria-labelledby="solutions-hub-heading">
            <p className={cn(shared.eyebrow, "mb-3")}>{m.seo_solutions_eyebrow()}</p>
            <h1
              id="solutions-hub-heading"
              className="font-heading text-3xl font-semibold leading-tight tracking-tight text-foreground sm:text-4xl"
            >
              {m.seo_solutions_heading_prefix()}
              <HandAccent>{m.seo_solutions_heading_accent()}</HandAccent>
            </h1>
            <p className="mt-2 max-w-3xl text-base leading-relaxed text-muted-foreground">
              {m.seo_solutions_lead()}
            </p>
          </header>

          <section aria-label={m.nav_footer_col_solutions()}>
            <div className={shared.directoryGrid}>
              {cards.map((item) => {
                const Icon = SOLUTION_ICONS[item.icon]
                return (
                  <ZoneLink
                    zone="main"
                    locale={locale}
                    key={item.slug}
                    href={item.href}
                    data-solution-slug={item.slug}
                    className={cn(shared.cardLink, "h-full stagger-enter")}
                  >
                    <Card className={shared.directoryCard}>
                      <div className={shared.directoryCardHead}>
                        <span className={shared.iconTile} aria-hidden="true"><Icon className="h-5 w-5" /></span>
                        <Badge variant="secondary" className="h-auto px-2.5 py-0.5 text-2xs">{item.tag}</Badge>
                      </div>
                      <h2>{item.title}</h2>
                      <p>{item.summary}</p>
                      <div className={shared.directoryCardFooter}>
                        <span>{m.seo_solutions_card_cta()}</span>
                        <ArrowRight size={15} aria-hidden="true" />
                      </div>
                    </Card>
                  </ZoneLink>
                )
              })}
            </div>
          </section>

          <nav className="mt-6 flex flex-wrap items-center gap-2.5" aria-label={m.seo_solutions_more_aria()}>
            <span className="pr-1 font-mono text-xs text-muted-foreground">{m.seo_solutions_more_eyebrow()}</span>
            {exploreItems.map(({ href, title, crossZone }) => (
              crossZone ? (
                <DocumentNavigationLink key={href} href={href} className={pillClass}>
                  <span>{title}</span>
                  <ArrowRight size={13} aria-hidden="true" />
                </DocumentNavigationLink>
              ) : (
                <ZoneLink key={href} zone="main" locale={locale} href={href} className={pillClass}>
                  <span>{title}</span>
                  <ArrowRight size={13} aria-hidden="true" />
                </ZoneLink>
              )
            ))}
          </nav>

          <DirectoryClosingCta
            compact
            ariaLabel={m.seo_solutions_closing_aria()}
            badge={m.seo_solutions_closing_badge()}
            heading={closingHeading}
            description={m.seo_solutions_closing_desc()}
            actions={(
              <>
                <DocumentNavigationLink
                  href="/sign-in"
                  data-solutions-cta="closing_get_started"
                  data-variant="default"
                  className={cn(buttonVariants({ size: "lg" }), "h-11 gap-2 px-6")}
                >
                  <span>{m.common_action_get_started()}</span> <ArrowRight size={16} aria-hidden="true" />
                </DocumentNavigationLink>
                <ZoneLink
                  zone="main"
                  locale={locale}
                  href="/download"
                  data-variant="secondary"
                  className={cn(buttonVariants({ variant: "secondary", size: "lg" }), "h-11 px-5")}
                >
                  {m.nav_download()}
                </ZoneLink>
              </>
            )}
          />
        </div>
      </SolutionsClickTracker>
    </DirectoryPageShell>
  )
}

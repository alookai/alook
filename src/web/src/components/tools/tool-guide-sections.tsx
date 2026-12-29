import type { ReactNode } from "react"
import Link from "next/link"
import * as m from "#paraglide/messages"
import { LandingFooter } from "@/components/home/landing-footer"
import { PublicSiteHeader } from "@/components/home/public-site-header"
import { ZoneLink } from "@/components/layout/public-layout"
import { DirectoryFaqSection } from "@/components/marketing/directory-shell"
import { Card } from "@/components/ui/card"
import { buildBreadcrumbSchema, buildFaqSchema, serializeJsonLd } from "@/lib/seo/json-ld"
import { TOOL_CONTAINER_CLASS } from "@/lib/tools/tool-shared"
import { TOOLS_HUB_URL, getOtherTools, toolUrl } from "@/lib/tools/tools-catalog"
import { ToolPageFrame } from "./tool-page-shell"

export const TOOL_GUIDE_LINK_CLASS = "font-medium text-foreground underline underline-offset-4 transition-opacity hover:opacity-75"

function ToolLocalFreeStamp({ compact, className }: { compact?: boolean; className?: string }) {
  if (compact) {
    return (
      <div data-slot="tool-local-free-stamp-compact" className={`pointer-events-none inline-flex -rotate-2 items-center rounded-sm border border-current px-2 py-0.5 text-primary opacity-90 mix-blend-multiply select-none dark:mix-blend-normal ${className ?? ""}`}>
        <span className="font-mono text-xs leading-none font-bold tracking-wider whitespace-nowrap">
          {m.tools_stamp_local_free()}
        </span>
      </div>
    )
  }
  return (
    <div data-slot="tool-local-free-stamp" className={`pointer-events-none inline-flex -rotate-3 flex-col items-center rounded-sm border-2 border-current p-0.5 text-primary opacity-90 mix-blend-multiply select-none dark:mix-blend-normal ${className ?? ""}`}>
      <div className="flex flex-col items-center gap-1 rounded-xs border border-dashed border-current/70 px-2.5 py-1.5 text-center">
        <span className="font-mono text-xs leading-none font-bold tracking-wider whitespace-nowrap">
          {m.tools_stamp_local_free()}
        </span>
        <span className="font-mono text-xs leading-none font-medium tracking-wider whitespace-nowrap opacity-85">
          {m.tools_stamp_in_browser()}
        </span>
      </div>
    </div>
  )
}

export function ToolHeroHeader({ breadcrumbLabel, eyebrow, heading, subtitle }: { breadcrumbLabel?: string; eyebrow?: string; heading: ReactNode; subtitle: string }) {
  return (
    <div className={TOOL_CONTAINER_CLASS}>
      <header className="hero pt-3 pb-3 sm:pt-5 sm:pb-4">
        <div className="flex items-center justify-between gap-3">
          {breadcrumbLabel ? (
            <nav
              aria-label={m.common_breadcrumb_aria()}
              className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
            >
              <Link
                href="/tools"
                prefetch={false}
                className="shrink-0 font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                {m.tools_breadcrumb_all()}
              </Link>
              <span aria-hidden="true">/</span>
              <span aria-current="page" className="truncate font-medium text-foreground">{breadcrumbLabel}</span>
            </nav>
          ) : (
            <p className="m-0 font-mono text-xs font-medium text-muted-foreground">{eyebrow}</p>
          )}
          <div className="shrink-0 sm:hidden"><ToolLocalFreeStamp compact /></div>
        </div>
        <div className="mt-1.5 flex items-end justify-between gap-4">
          <div className="min-w-0">
            <h1 className="m-0 font-heading text-2xl font-semibold tracking-tight leading-tight sm:text-3xl">{heading}</h1>
            <p className="mt-1 mb-0 max-w-[68ch] text-sm leading-snug text-muted-foreground">{subtitle}</p>
          </div>
          <div className="hidden shrink-0 sm:block"><ToolLocalFreeStamp /></div>
        </div>
      </header>
    </div>
  )
}

function GuideBand({ headingId, eyebrow, heading, intro, children }: { headingId: string; eyebrow: string; heading: string; intro?: string; children: ReactNode }) {
  return (
    <section className="py-16" aria-labelledby={headingId}>
      <div className={TOOL_CONTAINER_CLASS}>
        <div className="mb-8 max-w-[65ch]">
          <p className="m-0 font-mono text-xs font-medium text-muted-foreground">{eyebrow}</p>
          <h2 id={headingId} className="mt-2 font-heading text-2xl font-semibold tracking-tight leading-tight sm:text-3xl">{heading}</h2>
          {intro ? <p className="mt-3 text-base leading-relaxed wrap-anywhere text-muted-foreground">{intro}</p> : null}
        </div>
        {children}
      </div>
    </section>
  )
}

export type ToolRoutePageProps = {
  slug: string; title: string; description: string; breadcrumbName: string; breadcrumbLabel: string
  eyebrow: string; heading: ReactNode; subtitle: string
  embedTitle: string; embedSubtitle: string; embedPoweredBy: string; workbench: ReactNode
  comparison: { headingId: string; eyebrow: string; heading: string; intro: string; columns: readonly [string, string, string]; rows: ReadonlyArray<readonly [string, string, string]>; monoMiddle?: boolean; footnote?: ReactNode }
  twoColumn: { headingId: string; eyebrow: string; heading: string; intro?: string; leftTitle: string; leftItems: ReadonlyArray<{ title: string; body: string }>; rightTitle: string; rightItems: ReadonlyArray<{ title: string; body: string }> }
  editorial: { headingId: string; eyebrow: string; heading: string; paragraphs: ReadonlyArray<ReactNode>; extraLinks: ReadonlyArray<{ href: string; label: string; isBlog?: boolean }> }
  faqHeadingId: string; faqHeading: ReactNode; faqs: ReadonlyArray<{ question: string; answer: string }>
  closingCta?: ReactNode
}

export function ToolRoutePage(props: ToolRoutePageProps) {
  const url = toolUrl(props.slug)
  const schemaJson = serializeJsonLd({
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebApplication",
        name: props.title,
        url,
        description: props.description,
        applicationCategory: "DeveloperApplication",
        operatingSystem: "Any",
        isAccessibleForFree: true,
        offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
        publisher: { "@type": "Organization", name: m.brand_name(), url: "https://alook.ai" },
      },
      buildBreadcrumbSchema([
        { name: m.seo_home_breadcrumb(), item: "https://alook.ai/" },
        { name: m.tools_breadcrumb_label(), item: TOOLS_HUB_URL },
        { name: props.breadcrumbName, item: url },
      ]),
      buildFaqSchema(props.faqs),
    ],
  })
  const { comparison, twoColumn, editorial } = props

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: schemaJson }} />
      <ToolPageFrame
        embedTitle={props.embedTitle}
        embedUrl={url}
        embedSubtitle={props.embedSubtitle}
        embedPoweredBy={props.embedPoweredBy}
        header={<PublicSiteHeader currentPath={`/tools/${props.slug}`} />}
        hero={<ToolHeroHeader breadcrumbLabel={props.breadcrumbLabel} eyebrow={props.eyebrow} heading={props.heading} subtitle={props.subtitle} />}
        workbench={props.workbench}
        guide={
          <>
            <GuideBand headingId={comparison.headingId} eyebrow={comparison.eyebrow} heading={comparison.heading} intro={comparison.intro}>
              <Card className="gap-0 overflow-hidden rounded-2xl bg-card p-0 shadow-xs">
                <table className={`block w-full border-collapse text-left text-sm leading-relaxed sm:table ${comparison.monoMiddle ? "sm:table-fixed" : ""}`}>
                  <thead className="hidden sm:table-header-group">
                    <tr className="border-b border-border bg-muted/40 font-mono text-xs text-muted-foreground">
                      {comparison.columns.map((col, idx) => (
                        <th key={col} scope="col" className={`px-4 py-3 font-semibold ${idx === 0 ? "sm:w-44 lg:w-52" : idx === 1 && comparison.monoMiddle ? "sm:w-64 lg:w-88" : ""}`}>{col}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="block sm:table-row-group">
                    {comparison.rows.map(([c1, c2, c3]) => (
                      <tr key={c1} className="flex flex-col gap-2.5 border-b border-border p-4 last:border-b-0 sm:table-row sm:p-0">
                        <td className="block align-top font-semibold text-foreground sm:table-cell sm:w-44 sm:px-4 sm:py-3 lg:w-52">{c1}</td>
                        <td className={`block min-w-0 align-top wrap-anywhere text-muted-foreground sm:table-cell sm:px-4 sm:py-3 ${comparison.monoMiddle ? "font-mono text-xs sm:w-64 sm:wrap-break-word lg:w-88" : ""}`}>
                          <span className="mb-0.5 block font-mono text-xs font-semibold text-foreground/80 sm:hidden">{comparison.columns[1]}</span>
                          {c2}
                        </td>
                        <td className="block min-w-0 align-top wrap-anywhere text-muted-foreground sm:table-cell sm:px-4 sm:py-3">
                          <span className="mb-0.5 block font-mono text-xs font-semibold text-foreground/80 sm:hidden">{comparison.columns[2]}</span>
                          {c3}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Card>
              {comparison.footnote ? <p className="mt-4 max-w-[65ch] text-sm leading-relaxed wrap-anywhere text-muted-foreground [&_code]:font-mono [&_code]:text-sm [&_code]:wrap-anywhere">{comparison.footnote}</p> : null}
            </GuideBand>

            <GuideBand headingId={twoColumn.headingId} eyebrow={twoColumn.eyebrow} heading={twoColumn.heading} intro={twoColumn.intro}>
              <div className="grid grid-cols-1 items-start gap-10 lg:grid-cols-2 lg:gap-14">
                {([[twoColumn.leftTitle, twoColumn.leftItems], [twoColumn.rightTitle, twoColumn.rightItems]] as const).map(([colTitle, items]) => (
                  <div key={colTitle} className="min-w-0 space-y-5">
                    <h3 className="m-0 font-heading text-lg font-semibold text-foreground">{colTitle}</h3>
                    <ul className="m-0 flex list-none flex-col gap-5 p-0">
                      {items.map((item) => (
                        <li key={item.title} className="min-w-0">
                          <h4 className="m-0 text-base font-semibold wrap-anywhere text-foreground">{item.title}</h4>
                          <p className="mt-1 mb-0 max-w-[65ch] text-sm leading-relaxed wrap-anywhere text-muted-foreground">{item.body}</p>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            </GuideBand>

            <GuideBand headingId={editorial.headingId} eyebrow={editorial.eyebrow} heading={editorial.heading}>
              <div className="flex max-w-[65ch] flex-col gap-4 text-base leading-relaxed wrap-anywhere text-muted-foreground [&_code]:font-mono [&_code]:text-sm [&_code]:wrap-anywhere">
                {editorial.paragraphs.map((p, i) => <p key={i} className="m-0">{p}</p>)}
              </div>
              <div className="mt-8 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-muted-foreground">
                <span>{m.tools_guide_explore_more()}</span>
                <Link href="/tools" prefetch={false} className={TOOL_GUIDE_LINK_CLASS}>
                  {m.tools_guide_all_free_tools()}
                </Link>
                {getOtherTools(props.slug).map((tool) => (
                  <Link key={tool.slug} href={tool.href} prefetch={false} className={TOOL_GUIDE_LINK_CLASS}>{tool.shortName}</Link>
                ))}
                {editorial.extraLinks.map((link) => (
                  link.isBlog ? <ZoneLink key={link.href} href={link.href} zone="main" className={TOOL_GUIDE_LINK_CLASS}>{link.label}</ZoneLink> : <Link key={link.href} href={link.href} className={TOOL_GUIDE_LINK_CLASS}>{link.label}</Link>
                ))}
              </div>
            </GuideBand>

            <DirectoryFaqSection headingId={props.faqHeadingId} heading={props.faqHeading} faqs={props.faqs} muted />
            {props.closingCta}
          </>
        }
        footer={<LandingFooter />}
      />
    </>
  )
}

import Link from "next/link"
import { ArrowRight } from "@/components/icons/lucide"
import { HandAccent } from "@/components/brand/hand-accent"
import technostalgia from "@/components/brand/technostalgia"
import { LandingFooter } from "@/components/home/landing-footer"
import landing from "@/components/home/landing-page.module.css"
import { PublicSiteHeader } from "@/components/home/public-site-header"
import { ToolHeroHeader } from "@/components/tools/tool-guide-sections"
import { Badge } from "@/components/ui/badge"
import { buttonVariants } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { buildBreadcrumbSchema, serializeJsonLd } from "@/lib/seo/json-ld"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import { TOOL_CONTAINER_CLASS } from "@/lib/tools/tool-shared"
import { LIVE_TOOLS, TOOLS_HUB_URL } from "@/lib/tools/tools-catalog"

const PAGE_TITLE = "Free Local Developer Tools for AI Coding Teams — Alook"
const PAGE_DESCRIPTION = "100% in-browser developer utilities for Claude Code, Codex, Cursor, and multi-agent teams. Zero uploads, zero login."

export const metadata = buildPublicPageMetadata({ title: PAGE_TITLE, description: PAGE_DESCRIPTION, path: "/tools" })

const TOOLS_HUB_SCHEMA_JSON = serializeJsonLd({
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "CollectionPage",
      name: PAGE_TITLE,
      url: TOOLS_HUB_URL,
      description: PAGE_DESCRIPTION,
      publisher: { "@type": "Organization", name: "Alook", url: "https://alook.ai" },
      mainEntity: {
        "@type": "ItemList",
        itemListElement: LIVE_TOOLS.map((tool, index) => ({ "@type": "ListItem", position: index + 1, name: tool.name, url: tool.url, description: tool.summary })),
      },
    },
    buildBreadcrumbSchema([{ name: "Home", item: "https://alook.ai/" }, { name: "Tools", item: TOOLS_HUB_URL }]),
  ],
})

export default function ToolsHubPage() {
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: TOOLS_HUB_SCHEMA_JSON }} />
      <div className={`landing ${technostalgia.theme} ${landing.page} flex min-h-svh flex-col bg-(--landing-section-bg) text-foreground`}>
        <PublicSiteHeader currentPath="/tools" />
        <main className="flex-1">
          <ToolHeroHeader
            eyebrow="Browser-local utilities · Zero login"
            heading={<>Free local developer <HandAccent>tools</HandAccent></>}
            subtitle="100% in-browser utilities for Claude Code, Codex, Cursor, and multi-agent teams. Zero uploads, zero login."
          />

          <section className="pb-14" aria-label="Available browser-local developer tools">
            <div className={TOOL_CONTAINER_CLASS}>
              <div className="grid grid-cols-1 gap-6 sm:grid-cols-2">
                {LIVE_TOOLS.map((tool) => (
                  <Card key={tool.slug} className="flex h-full flex-col justify-between gap-5 rounded-2xl border border-border bg-card p-5 shadow-xs sm:p-6">
                    <div className="flex flex-col gap-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <Badge variant="outline" className="font-mono text-xs">{tool.category}</Badge>
                        <span className="font-mono text-xs text-muted-foreground">Runs locally</span>
                      </div>
                      <h2 className="m-0 font-heading text-xl font-semibold tracking-tight leading-snug text-foreground">{tool.name}</h2>
                      <p className="m-0 text-sm leading-relaxed text-muted-foreground">{tool.summary}</p>
                      <div className="flex flex-wrap gap-2 pt-1">
                        {tool.features.map((f) => <Badge key={f} variant="secondary" className="text-xs font-medium">{f}</Badge>)}
                      </div>
                    </div>
                    <div className="border-t border-border pt-4">
                      <Link href={tool.href} className="inline-flex min-h-11 items-center gap-1.5 text-sm font-semibold text-foreground underline underline-offset-4 transition-opacity hover:opacity-75 sm:min-h-9">
                        Open tool<ArrowRight className="size-4" aria-hidden="true" />
                      </Link>
                    </div>
                  </Card>
                ))}
              </div>
            </div>
          </section>

          <section className="border-t border-border py-14" aria-labelledby="tools-alook-cta-heading">
            <div className={TOOL_CONTAINER_CLASS}>
              <Card className="flex flex-col gap-4 rounded-2xl border border-primary/25 bg-primary/8 p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
                <div className="flex max-w-[64ch] flex-col gap-2">
                  <p className="m-0 font-mono text-xs font-medium text-muted-foreground">Live rooms for humans and local agents</p>
                  <h2 id="tools-alook-cta-heading" className="m-0 font-heading text-xl font-semibold tracking-tight leading-snug sm:text-2xl">
                    Ready to collaborate live instead of exporting files?
                  </h2>
                  <p className="m-0 text-sm leading-relaxed text-muted-foreground">
                    Connect Claude Code, Codex, and teammates in one invite-only Alook room. Your files and CLI credentials stay on your own computer with built-in local PII filters and zero token markup—Free ($0), Studio ($20/mo), or House ($40/mo).
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-3">
                  <Link href="/download" className={buttonVariants({ size: "lg", className: "px-4" })}>Download Alook<ArrowRight className="size-4" aria-hidden="true" /></Link>
                  <Link href="/pricing" className={buttonVariants({ variant: "outline", size: "lg", className: "px-4" })}>View pricing</Link>
                </div>
              </Card>
            </div>
          </section>
        </main>
        <LandingFooter />
      </div>
    </>
  )
}

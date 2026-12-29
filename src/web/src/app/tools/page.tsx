import Link from "next/link"
import * as m from "#paraglide/messages"
import { ArrowRight, ArrowUpRight } from "@/components/icons/lucide"
import { HandAccent } from "@/components/brand/hand-accent"
import technostalgia from "@/components/brand/technostalgia"
import { LandingFooter } from "@/components/home/landing-footer"
import landing from "@/components/home/landing-page.module.css"
import { PublicSiteHeader } from "@/components/home/public-site-header"
import { ToolHeroHeader } from "@/components/tools/tool-guide-sections"
import { buttonVariants } from "@/components/ui/button"
import { buildBreadcrumbSchema, serializeJsonLd } from "@/lib/seo/json-ld"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import { TOOL_CONTAINER_CLASS } from "@/lib/tools/tool-shared"
import { LIVE_TOOLS, TOOLS_HUB_URL, type ToolCatalogEntry } from "@/lib/tools/tools-catalog"

const PAGE_TITLE = m.tools_hub_meta_title()
const PAGE_DESCRIPTION = m.tools_hub_meta_desc()

export const metadata = buildPublicPageMetadata({ title: PAGE_TITLE, description: PAGE_DESCRIPTION, path: "/tools" })

const HUB_GROUPS: ReadonlyArray<{ num: string; title: string; slugs: readonly string[] }> = [
  {
    num: "01",
    title: m.tools_hub_group_repo(),
    slugs: [
      "agents-md-generator",
      "agent-rules-converter",
      "skill-md-generator",
      "claude-code-guardrails-builder",
    ],
  },
  {
    num: "02",
    title: m.tools_hub_group_configs(),
    slugs: ["mcp-config-converter", "codex-config-generator", "opencode-config-generator"],
  },
  {
    num: "03",
    title: m.tools_hub_group_cost(),
    slugs: [
      "claude-code-session-viewer",
      "claude-context-window-calculator",
      "ai-agent-cost-calculator",
    ],
  },
]

const TOOLS_BY_SLUG = new Map<string, ToolCatalogEntry>(LIVE_TOOLS.map((t) => [t.slug, t]))

const TOOLS_HUB_SCHEMA_JSON = serializeJsonLd({
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "CollectionPage",
      name: PAGE_TITLE,
      url: TOOLS_HUB_URL,
      description: PAGE_DESCRIPTION,
      publisher: { "@type": "Organization", name: m.brand_name(), url: "https://alook.ai" },
      mainEntity: {
        "@type": "ItemList",
        itemListElement: LIVE_TOOLS.map((tool, index) => ({
          "@type": "ListItem",
          position: index + 1,
          name: tool.name,
          url: tool.url,
          description: tool.summary,
        })),
      },
    },
    buildBreadcrumbSchema([
      { name: m.seo_home_breadcrumb(), item: "https://alook.ai/" },
      { name: m.tools_breadcrumb_label(), item: TOOLS_HUB_URL },
    ]),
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
            eyebrow={m.tools_hub_eyebrow()}
            heading={
              <>
                {m.tools_hub_heading_prefix()}
                <HandAccent>{m.tools_hub_heading_accent()}</HandAccent>
              </>
            }
            subtitle={m.tools_hub_subtitle()}
          />

          <section className="pb-14" aria-label={m.tools_hub_list_aria()}>
            <div className={`${TOOL_CONTAINER_CLASS} flex flex-col gap-9 pt-2`}>
              {HUB_GROUPS.map((group) => {
                const items = group.slugs.map((s) => TOOLS_BY_SLUG.get(s)).filter((t): t is ToolCatalogEntry => Boolean(t))
                return (
                  <div key={group.num} className="flex flex-col gap-3">
                    <h2 className="m-0 font-mono text-xs font-semibold tabular-nums text-muted-foreground">{group.num} · {group.title}</h2>
                    <div className={`grid grid-cols-1 gap-x-8 gap-y-5 ${items.length === 4 ? "md:grid-cols-2" : "md:grid-cols-3"}`}>
                      {items.map((tool) => (
                        <Link key={tool.slug} href={tool.href} className="group -mx-3 flex flex-col justify-between gap-2.5 rounded-xl p-3 transition-colors hover:bg-foreground/4">
                          <div className="flex flex-col gap-1.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-mono text-xs text-muted-foreground">{tool.category}</span>
                              <ArrowUpRight className="size-4 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground" aria-hidden="true" />
                            </div>
                            <h3 className="m-0 font-heading text-lg font-semibold leading-snug tracking-tight text-foreground">{tool.name}</h3>
                            <p className="m-0 text-sm leading-relaxed text-muted-foreground">{tool.hubSummary}</p>
                          </div>
                          <span className="font-mono text-xs text-muted-foreground">{tool.features.join(" · ")}</span>
                        </Link>
                      ))}
                    </div>
                  </div>
                )
              })}
            </div>
          </section>

          <section className="py-12" aria-labelledby="tools-alook-cta-heading">
            <div className={TOOL_CONTAINER_CLASS}>
              <div className="flex flex-col gap-4 rounded-2xl bg-primary/8 p-5 sm:flex-row sm:items-center sm:justify-between sm:p-7">
                <div className="flex max-w-[64ch] flex-col gap-1.5">
                  <p className="m-0 font-mono text-xs font-medium text-muted-foreground">
                    {m.tools_hub_closing_eyebrow()}
                  </p>
                  <h2
                    id="tools-alook-cta-heading"
                    className="m-0 font-heading text-xl font-semibold tracking-tight leading-snug sm:text-2xl"
                  >
                    {m.tools_hub_closing_heading()}
                  </h2>
                  <p className="m-0 text-sm leading-relaxed text-muted-foreground">
                    {m.tools_hub_closing_desc()}
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-3">
                  <Link href="/download" className={buttonVariants({ size: "lg", className: "px-4" })}>
                    {m.agents_rt_docs_download_alook()}
                    <ArrowRight className="size-4" aria-hidden="true" />
                  </Link>
                  <Link
                    href="/pricing"
                    className={buttonVariants({ variant: "outline", size: "lg", className: "px-4" })}
                  >
                    {m.tools_hub_view_pricing()}
                  </Link>
                </div>
              </div>
            </div>
          </section>
        </main>
        <LandingFooter />
      </div>
    </>
  )
}

import type { ReactNode } from "react"
import * as m from "#paraglide/messages"
import { ArrowRight, Check } from "lucide-react"
import { ZoneLink } from "@/components/layout/zone-link"
import { Card } from "@/components/ui/card"
import type { PublicLocale } from "@/lib/i18n/public-routes"
import { cn } from "@/lib/utils"
import type { CampaignPillarContent, CampaignRelatedGuide } from "./campaign-pillar-content"
import { DocumentNavigationLink } from "./document-navigation-link"
import styles from "./landing-page.module.css"

function PillarSection({
  id,
  eyebrow,
  heading,
  lead,
  compactHeading = false,
  children,
}: {
  id: string
  eyebrow: string
  heading: string
  lead?: string
  compactHeading?: boolean
  children: ReactNode
}) {
  return (
    <section aria-labelledby={id} className="py-16 sm:py-24">
      <div className="max-w-3xl space-y-3">
        <p className="font-mono text-xs text-(--landing-text-muted)">{eyebrow}</p>
        <h2
          id={id}
          className={cn(
            "text-2xl font-semibold tracking-tight leading-tight text-(--landing-text)",
            compactHeading ? "sm:text-3xl" : "sm:text-4xl",
          )}
        >
          {heading}
        </h2>
        {lead ? (
          <p className="text-base leading-relaxed text-(--landing-text-muted)">{lead}</p>
        ) : null}
      </div>
      {children}
    </section>
  )
}

function RelatedGuideCard({
  guide,
  locale,
}: {
  guide: CampaignRelatedGuide
  locale?: PublicLocale
}) {
  const cardClass = "group flex min-h-11 flex-col justify-between gap-3 rounded-xl border border-(--landing-border) bg-card p-5 text-left transition-colors duration-150 hover:border-(--landing-accent) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--landing-text)"
  const content = (
    <>
      <div className="space-y-2">
        <span className="inline-block font-mono text-xs text-(--landing-text-muted)">
          {guide.kind}
        </span>
        <h3 className="text-base font-semibold tracking-tight text-(--landing-text) group-hover:text-(--landing-accent-dim) dark:group-hover:text-(--landing-accent)">
          {guide.title}
        </h3>
        <p className="text-sm leading-relaxed text-(--landing-text-muted)">{guide.summary}</p>
      </div>
      <span className="inline-flex items-center gap-1.5 text-sm font-medium text-(--landing-accent-dim) dark:text-(--landing-accent)">
        <span>{m.campaign_pillar_read_guide()}</span>
        <ArrowRight size={14} aria-hidden="true" />
      </span>
    </>
  )
  return guide.crossZone ? (
    <DocumentNavigationLink href={guide.href} className={cardClass}>{content}</DocumentNavigationLink>
  ) : (
    <ZoneLink zone="main" locale={locale} href={guide.href} className={cardClass}>{content}</ZoneLink>
  )
}

export function CampaignPillarSections({
  pillar,
  locale,
}: {
  pillar: CampaignPillarContent
  locale?: PublicLocale
}) {
  const setupStepsSection = pillar.setupSteps ? (
    <PillarSection
      id="pillar-setup-heading"
      eyebrow={pillar.setupSteps.eyebrow}
      heading={pillar.setupSteps.heading}
      lead={pillar.setupSteps.lead}
    >
      <div className="mt-8 grid gap-4 lg:grid-cols-3">
        {pillar.setupSteps.steps.map((step) => (
          <Card key={step.step} className="flex flex-col gap-2.5 p-6">
            <span className="font-mono text-xs text-(--landing-accent-dim) dark:text-(--landing-accent)">
              {step.step}
            </span>
            <h3 className="text-base font-semibold tracking-tight text-(--landing-text)">
              {step.title}
            </h3>
            <p className="text-sm leading-relaxed text-(--landing-text-muted)">{step.detail}</p>
          </Card>
        ))}
      </div>
      <div className="mt-6 grid gap-4 sm:grid-cols-2">
        {pillar.setupSteps.notes.map((note) => (
          <p key={note} className="rounded-xl bg-muted/40 p-4 text-sm leading-relaxed text-(--landing-text-muted)">
            {note}
          </p>
        ))}
      </div>
    </PillarSection>
  ) : null

  return (
    <div
      id="guide"
      data-testid="campaign-pillar-sections"
      className="bg-(--landing-bg) text-(--landing-text)"
    >
      <div className={cn(styles.siteContainer)}>
        <PillarSection
          id="pillar-opener-heading"
          eyebrow={pillar.opener.eyebrow}
          heading={pillar.opener.heading}
        >
          <div className="mt-6 max-w-[65ch] space-y-5">
            <p className="border-l-2 border-(--landing-accent) pl-5 text-base font-medium leading-relaxed text-(--landing-text) sm:text-lg">
              {pillar.opener.directAnswer}
            </p>
            <div className="space-y-4 text-base leading-relaxed text-(--landing-text-muted)">
              {pillar.opener.paragraphs.map((paragraph) => (
                <p key={paragraph}>{paragraph}</p>
              ))}
            </div>
          </div>
        </PillarSection>

        {pillar.setupStepsFirst ? setupStepsSection : null}

        <PillarSection
          id="pillar-comparison-heading"
          eyebrow={pillar.comparison.eyebrow}
          heading={pillar.comparison.heading}
          lead={pillar.comparison.lead}
        >
          <Card className="mt-8 overflow-hidden p-0">
            <div className="overflow-x-auto scrollbar-none">
              <table className="w-full min-w-160 border-collapse text-left text-sm leading-relaxed">
                <thead>
                  <tr className="border-b border-(--landing-border) bg-(--landing-section-bg)/60 dark:bg-white/4">
                    {pillar.comparison.columns.map((column, index) => (
                      <th
                        key={column}
                        scope="col"
                        className={cn(
                          "px-4 py-3.5 font-semibold text-(--landing-text)",
                          index === pillar.comparison.highlightColumnIndex &&
                            "bg-(--landing-section-bg)/70 dark:bg-white/6",
                        )}
                      >
                        {column}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-(--landing-border)">
                  {pillar.comparison.rows.map((row) => (
                    <tr key={row.factor} className="align-top">
                      <th scope="row" className="w-44 px-4 py-4 font-semibold text-(--landing-text)">
                        {row.factor}
                      </th>
                      {row.cells.map((cell, cellIdx) => {
                        const colIndex = cellIdx + 1
                        const highlighted = colIndex === pillar.comparison.highlightColumnIndex
                        return (
                          <td
                            key={`${row.factor}-${colIndex}`}
                            className={cn(
                              "px-4 py-4 wrap-break-word",
                              highlighted
                                ? "bg-(--landing-section-bg)/35 text-(--landing-text) dark:bg-white/3"
                                : "text-(--landing-text-muted)",
                            )}
                          >
                            {cell}
                          </td>
                        )
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
          <p className="mt-5 max-w-3xl text-sm leading-relaxed text-(--landing-text-muted)">
            {pillar.comparison.boundaryNote}
          </p>
        </PillarSection>

        <PillarSection
          id="pillar-workflows-heading"
          eyebrow={pillar.workflows.eyebrow}
          heading={pillar.workflows.heading}
          lead={pillar.workflows.lead}
        >
          <div className="mt-8 grid gap-4 lg:grid-cols-3">
            {pillar.workflows.items.map((item) => (
              <Card key={item.index} className="flex flex-col gap-3 p-6">
                <span className="font-mono text-xs text-(--landing-text-muted)">{item.index}</span>
                <h3 className="text-lg font-semibold tracking-tight text-(--landing-text)">
                  {item.title}
                </h3>
                <p className="text-sm font-medium leading-relaxed text-(--landing-text)">
                  {item.summary}
                </p>
                <p className="text-sm leading-relaxed text-(--landing-text-muted)">{item.detail}</p>
              </Card>
            ))}
          </div>
        </PillarSection>

        {!pillar.setupStepsFirst ? setupStepsSection : null}

        <PillarSection
          id="pillar-decision-heading"
          eyebrow={pillar.decisionSplit.eyebrow}
          heading={pillar.decisionSplit.heading}
          lead={pillar.decisionSplit.lead}
        >
          <div className="mt-8 grid gap-4 sm:grid-cols-2">
            {[pillar.decisionSplit.left, pillar.decisionSplit.right].map((column) => (
              <Card key={column.tag} className="flex flex-col gap-4 p-6">
                <span className="font-mono text-xs text-(--landing-text-muted)">{column.tag}</span>
                <h3 className="text-lg font-semibold tracking-tight text-(--landing-text)">
                  {column.heading}
                </h3>
                <p className="text-sm leading-relaxed text-(--landing-text-muted)">{column.summary}</p>
                <ul className="space-y-3 text-sm leading-relaxed text-(--landing-text)">
                  {column.points.map((point) => (
                    <li key={point} className="flex items-start gap-2.5">
                      <Check size={15} className="mt-1 shrink-0 text-(--landing-accent)" aria-hidden="true" />
                      <span>{point}</span>
                    </li>
                  ))}
                </ul>
              </Card>
            ))}
          </div>
        </PillarSection>

        <PillarSection
          id="pillar-related-heading"
          eyebrow={pillar.relatedGuides.eyebrow}
          heading={pillar.relatedGuides.heading}
          compactHeading
        >
          <div className="mt-6 grid gap-3 sm:grid-cols-2">
            {pillar.relatedGuides.items.map((guide) => (
              <RelatedGuideCard key={guide.href} guide={guide} locale={locale} />
            ))}
          </div>
        </PillarSection>
      </div>
    </div>
  )
}

import type { Metadata } from "next"
import * as m from "#paraglide/messages"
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
import { ZoneLink } from "@/components/layout/zone-link"
import { LandingFooter } from "@/components/home/landing-footer"
import { PublicSiteHeader } from "@/components/home/public-site-header"
import landing from "@/components/home/landing-page.module.css"
import {
  localizePublicUrl,
  toBcp47LangTag,
  type PublicLocale,
} from "@/lib/i18n/public-routes"
import {
  buildBreadcrumbSchema,
  buildFaqSchema,
  buildHomeBreadcrumbItem,
  serializeJsonLd,
} from "@/lib/seo/json-ld"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import { AUTHORIZED_SUB_PROCESSORS } from "@/lib/dpa"
import { CopyCommandBar } from "./copy-command-bar"
import {
  EVERYDAY_PROTECTIONS,
  HOSTING_FACTS,
  LOCAL_BOUNDARY_POINTS,
  PRIVACY_FILTER_STEPS,
  SECURITY_DESCRIPTION,
  SECURITY_FAQS,
  SECURITY_HERO_SUBLINE,
  SELF_HOST_COMMANDS,
  SHARED_BOUNDARY_POINTS,
  type ProtectionItem,
} from "./security-content"
import editorial from "@/styles/public-editorial.module.css"
import styles from "./security.module.css"

export function buildSecurityMetadata(locale: PublicLocale = "en"): Metadata {
  return buildPublicPageMetadata({
    title: m.security_meta_title(),
    description: SECURITY_DESCRIPTION,
    path: "/security",
    locale,
    alternateTypes: { "text/markdown": "/security.md" },
  })
}

const PROTECTION_ICONS: Record<ProtectionItem["id"], typeof Lock> = {
  rooms: Lock,
  "hidden-bots": EyeOff,
  "local-logins": KeyRound,
  "open-source": Code2,
}

export function SecurityView({ locale = "en" }: { locale?: PublicLocale } = {}) {
  const securityUrl = localizePublicUrl("/security", locale)
  const securitySchemaJson = serializeJsonLd({
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebPage",
        name: m.security_meta_title(),
        url: securityUrl,
        description: SECURITY_DESCRIPTION,
        inLanguage: toBcp47LangTag(locale),
      },
      buildBreadcrumbSchema([
        { name: m.seo_home_breadcrumb(), item: buildHomeBreadcrumbItem(locale) },
        { name: m.security_breadcrumb_title(), item: securityUrl },
      ]),
      buildFaqSchema(SECURITY_FAQS),
    ],
  })

  return (
    <div className={`landing ${landing.page} ${styles.page}`}>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: securitySchemaJson }}
      />
      <PublicSiteHeader currentPath="/security" />

      <main>
        <div className={styles.heroBand}>
          <header className={styles.hero}>
            <p className={editorial.eyebrow}>{m.security_hero_eyebrow()}</p>
            <h1>
              {m.security_hero_heading_prefix()}
              <HandAccent>{m.common_computer()}</HandAccent>
            </h1>
            <p className={styles.subline}>{SECURITY_HERO_SUBLINE}</p>
            <div className={styles.heroLinks}>
              <GithubOutboundLink
                surface="landing"
                target="_blank"
                rel="noopener noreferrer"
                className={styles.heroLink}
              >
                {m.security_hero_github_link()}
                <ArrowUpRight className="size-4" aria-hidden="true" />
              </GithubOutboundLink>
              <ZoneLink zone="main" locale={locale} href="/privacy" className={styles.heroLink}>
                {m.legal_privacy_title()}
                <ArrowUpRight className="size-4" aria-hidden="true" />
              </ZoneLink>
              <ZoneLink zone="main" locale={locale} href="/dpa" className={styles.heroLink}>
                {m.legal_dpa_title()}
                <ArrowUpRight className="size-4" aria-hidden="true" />
              </ZoneLink>
            </div>
          </header>
        </div>

        <div className={editorial.editorialBody}>
          <div className={styles.container}>
            <section className={editorial.section} aria-labelledby="boundary-heading">
              <div className={editorial.sectionHeader}>
                <h2 id="boundary-heading">{m.security_boundary_heading()}</h2>
                <p className={editorial.sectionLead}>{m.security_boundary_lead()}</p>
              </div>

              <div className={styles.boundarySplit}>
                <div className={`${styles.boundaryCol} ${styles.boundaryColLocal}`}>
                  <div className={styles.boundaryColHead}>
                    <div>
                      <div className={styles.boundaryColTitleGroup}>
                        <Laptop className={styles.boundaryIconLocal} aria-hidden="true" />
                        <h3>{m.security_boundary_local_heading()}</h3>
                      </div>
                      <p className={styles.boundaryColTag}>{m.security_boundary_local_tag()}</p>
                    </div>
                  </div>
                  <ul className={styles.boundaryList}>
                    {LOCAL_BOUNDARY_POINTS.map((point) => (
                      <li key={point.label}>
                        <p className={styles.boundaryRowLabel}>
                          <span className={styles.boundaryMarkerLocal} aria-hidden="true" />
                          <span>{point.label}</span>
                        </p>
                        <p className={styles.boundaryRowDetail}>{point.detail}</p>
                      </li>
                    ))}
                  </ul>
                </div>

                <div className={styles.boundaryCol}>
                  <div className={styles.boundaryColHead}>
                    <div>
                      <div className={styles.boundaryColTitleGroup}>
                        <MessagesSquare className={styles.boundaryIconShared} aria-hidden="true" />
                        <h3>{m.security_boundary_shared_heading()}</h3>
                      </div>
                      <p className={styles.boundaryColTag}>{m.security_boundary_shared_tag()}</p>
                    </div>
                  </div>
                  <ul className={styles.boundaryList}>
                    {SHARED_BOUNDARY_POINTS.map((point) => (
                      <li key={point.label}>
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

            <section className={editorial.section} aria-labelledby="filter-heading">
              <div className={editorial.sectionHeader}>
                <h2 id="filter-heading">{m.security_filter_heading()}</h2>
                <p className={editorial.sectionLead}>
                  {m.security_filter_lead_prefix()}
                  <strong>{m.security_filter_lead_path()}</strong>
                  {m.security_filter_lead_suffix()}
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
                  aria-label={m.security_specimen_aria()}
                >
                  <div className={styles.specimenBar}>
                    <span className={styles.specimenBarTitle}>
                      <Laptop className="size-3.5" aria-hidden="true" />
                      <span>{m.security_specimen_bar_title()}</span>
                    </span>
                    <span>{m.security_filter_label()}</span>
                  </div>
                  <div className={styles.specimenBody}>
                    <div className={styles.specimenDraftMeta}>
                      <span>{m.security_specimen_draft_label()}</span>
                      <span>{m.security_specimen_draft_to()}</span>
                    </div>
                    <p className={styles.specimenDraftText}>
                      {m.security_specimen_draft_prefix()}
                      <span className={styles.specimenFlagged} translate="no">415-555-0194</span>
                      {m.security_specimen_draft_mid()}
                      <span className={styles.specimenFlagged} translate="no">
                        sk-ant-api03-••••
                      </span>
                    </p>
                    <div className={styles.specimenVerdict}>
                      <ShieldAlert className={styles.specimenVerdictIcon} aria-hidden="true" />
                      <div>
                        <p className={styles.specimenVerdictTitle}>
                          {m.security_specimen_verdict_title()}
                        </p>
                        <p className={styles.specimenVerdictDetail}>
                          {m.security_specimen_verdict_detail()}
                        </p>
                      </div>
                    </div>
                  </div>
                  <figcaption className={styles.specimenFoot}>
                    <span>{m.security_specimen_foot_note()}</span>
                    <span className={styles.specimenSafeTag}>
                      <ShieldCheck className="size-3.5" aria-hidden="true" />
                      <span>{m.security_specimen_safe_tag()}</span>
                    </span>
                  </figcaption>
                </figure>
              </div>
            </section>

            <section className={editorial.section} aria-labelledby="protections-heading">
              <div className={editorial.sectionHeader}>
                <h2 id="protections-heading">{m.security_protections_heading()}</h2>
                <p className={editorial.sectionLead}>{m.security_protections_lead()}</p>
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

            <section className={editorial.section} aria-labelledby="hosting-heading">
              <div className={editorial.sectionHeader}>
                <h2 id="hosting-heading">{m.security_hosting_heading()}</h2>
                <p className={editorial.sectionLead}>{m.security_hosting_lead()}</p>
              </div>

              <div className={styles.hostingGrid}>
                {HOSTING_FACTS.map(({ id, title, body }) => (
                  <article key={id} className={styles.tonalCard}>
                    <h3>{title}</h3>
                    <p>{body}</p>
                  </article>
                ))}
              </div>
            </section>

            <section className={editorial.section} aria-labelledby="sub-processors-heading">
              <div className={editorial.sectionHeader}>
                <h2 id="sub-processors-heading">{m.security_subprocessors_heading()}</h2>
                <p className={editorial.sectionLead}>{m.security_subprocessors_lead()}</p>
              </div>

              <div className={styles.subProcessorList}>
                {AUTHORIZED_SUB_PROCESSORS.map((item) => (
                  <article key={item.name} className={styles.tonalCard}>
                    <dl className={styles.subProcessorMeta}>
                      <div>
                        <dt>{m.legal_dpa_a3_col_name()}</dt>
                        <dd>
                          <strong translate="no">{item.name}</strong>
                          {item.affiliates ? (
                            <span className={styles.subProcessorAffiliates}> {item.affiliates}</span>
                          ) : null}
                        </dd>
                      </div>
                      <div>
                        <dt>{m.legal_dpa_a3_col_location()}</dt>
                        <dd>{item.location}</dd>
                      </div>
                      <div>
                        <dt>{m.legal_dpa_a3_col_purpose()}</dt>
                        <dd>{item.purpose}</dd>
                      </div>
                      <div>
                        <dt>{m.legal_dpa_a3_col_safeguard()}</dt>
                        <dd>{item.safeguard}</dd>
                      </div>
                    </dl>
                  </article>
                ))}
              </div>
              <p className={styles.subProcessorNote}>{m.security_subprocessors_note()}</p>
            </section>

            <section className={editorial.section} aria-labelledby="compliance-heading">
              <div className={editorial.sectionHeader}>
                <h2 id="compliance-heading">{m.security_compliance_heading()}</h2>
                <p className={editorial.sectionLead}>{m.security_compliance_lead()}</p>
              </div>

              <div className={styles.complianceGrid}>
                <article className={styles.tonalCard}>
                  <h3>{m.security_compliance_dpa_title()}</h3>
                  <p>{m.security_compliance_dpa_body()}</p>
                  <div className={styles.complianceLinks}>
                    <ZoneLink zone="main" locale={locale} href="/dpa" className={styles.inlineLink}>
                      {m.security_compliance_dpa_cta()}
                    </ZoneLink>
                    <ZoneLink
                      zone="main"
                      locale={locale}
                      href="/privacy#account-deletion"
                      className={styles.inlineLink}
                    >
                      {m.security_compliance_deletion_cta()}
                    </ZoneLink>
                  </div>
                </article>
                <article className={styles.tonalCard}>
                  <h3>{m.security_disclosure_title()}</h3>
                  <p>{m.security_disclosure_body()}</p>
                  <div className={styles.complianceLinks}>
                    <a href="mailto:security@alook.ai" className={styles.inlineLink} translate="no">
                      security@alook.ai
                    </a>
                    <a href="/.well-known/security.txt" className={styles.inlineLink}>
                      {m.security_disclosure_txt_cta()}
                    </a>
                  </div>
                </article>
              </div>
            </section>

            <section className={editorial.section} aria-labelledby="faq-heading">
              <div className={editorial.faqLayout}>
                <div className={editorial.faqIntro}>
                  <h2 id="faq-heading">
                    {m.common_faq_heading_prefix()}
                    <HandAccent>{m.common_faq_heading_accent()}</HandAccent>
                  </h2>
                  <p>{m.security_faq_intro()}</p>
                </div>

                <div className={editorial.faqList}>
                  {SECURITY_FAQS.map(({ question, answer }, index) => (
                    <details key={question} className={editorial.faqItem} open={index < 2}>
                      <summary>
                        <span>{question}</span>
                        <span className={editorial.faqMarker} aria-hidden="true" />
                      </summary>
                      <p className={editorial.faqAnswer}>{answer}</p>
                    </details>
                  ))}
                </div>
              </div>
            </section>

            <section className={editorial.section} aria-labelledby="self-host-heading">
              <div className={editorial.sectionHeader}>
                <h2 id="self-host-heading">{m.security_self_host_heading()}</h2>
                <p className={editorial.sectionLead}>
                  {m.security_self_host_lead_prefix()}
                  <strong>{m.security_self_host_lead_runtime()}</strong>
                  {m.common_sentence_period()}
                </p>
              </div>

              <CopyCommandBar
                command="npx @alook/app onboard"
                hint={m.security_cmd_onboard_hint()}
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
                <span>{m.security_self_host_footer_prompt()}</span>
                <ZoneLink zone="main" locale={locale} href="/pricing" className={styles.inlineLink}>
                  {m.security_self_host_compare_link()}
                </ZoneLink>
                <ZoneLink zone="main" locale={locale} href="/contact" className={styles.inlineLink}>
                  {m.security_self_host_ask_link()}
                </ZoneLink>
              </div>
            </section>
          </div>
        </div>
      </main>

      <LandingFooter />
    </div>
  )
}

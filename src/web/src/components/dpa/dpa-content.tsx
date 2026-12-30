import * as m from "#paraglide/messages"
import { DATA_PROCESSING_ADDENDUM } from "@/lib/dpa"
import { cn } from "@/lib/utils"
import { DpaAnnexes } from "./dpa-annexes"

const linkClass =
  "underline decoration-foreground/30 underline-offset-3 transition-colors hover:decoration-foreground/60"

const chipClass = [
  "rounded-lg bg-muted/50 px-3 py-1.5 text-xs font-medium",
  "text-foreground/80 transition-colors hover:bg-muted hover:text-foreground",
].join(" ")

function SecurityEmailLink() {
  return (
    <a href={`mailto:${DATA_PROCESSING_ADDENDUM.securityEmail}`} className={linkClass} translate="no">
      {DATA_PROCESSING_ADDENDUM.securityEmail}
    </a>
  )
}

export function DpaContent({ className }: { className?: string }) {
  const jumpLinks = [
    { href: "#sub-processors", label: m.legal_dpa_jump_subprocessors() },
    { href: "#annex-i", label: m.legal_dpa_jump_annex_i() },
    { href: "#annex-ii", label: m.legal_dpa_jump_annex_ii() },
    { href: "#annex-iii", label: m.legal_dpa_jump_annex_iii() },
    { href: "#execution", label: m.legal_dpa_jump_execution() },
  ] as const

  const sccClauses = [
    [m.legal_dpa_s9_1_c7_lead(), m.legal_dpa_s9_1_c7_body()],
    [m.legal_dpa_s9_1_c9_lead(), m.legal_dpa_s9_1_c9_body()],
    [m.legal_dpa_s9_1_c11_lead(), m.legal_dpa_s9_1_c11_body()],
    [m.legal_dpa_s9_1_c17_lead(), m.legal_dpa_s9_1_c17_body()],
    [m.legal_dpa_s9_1_c18_lead(), m.legal_dpa_s9_1_c18_body()],
    [m.legal_dpa_s9_1_annex_lead(), m.legal_dpa_s9_1_annex_body()],
  ] as const

  const sccClarifications = [
    [m.legal_dpa_s9_2_del_lead(), m.legal_dpa_s9_2_del_body()],
    [m.legal_dpa_s9_2_audit_lead(), m.legal_dpa_s9_2_audit_body()],
    [m.legal_dpa_s9_2_gov_lead(), m.legal_dpa_s9_2_gov_body()],
  ] as const

  const ukTables = [
    [m.legal_dpa_s9_3_t1_lead(), m.legal_dpa_s9_3_t1_body()],
    [m.legal_dpa_s9_3_t2_lead(), m.legal_dpa_s9_3_t2_body()],
    [m.legal_dpa_s9_3_t3_lead(), m.legal_dpa_s9_3_t3_body()],
    [m.legal_dpa_s9_3_t4_lead(), m.legal_dpa_s9_3_t4_body()],
  ] as const

  return (
    <div
      className={cn(className)}
      data-dpa-version={DATA_PROCESSING_ADDENDUM.version}
      data-dpa-updated={DATA_PROCESSING_ADDENDUM.lastUpdated}
    >
      <div className="mb-8 rounded-xl bg-muted/40 p-5 text-sm text-foreground/80 print:break-inside-avoid">
        <dl className="space-y-1.5">
          <div>
            <dt className="inline font-semibold text-foreground">{m.legal_dpa_meta_last_updated_label()} </dt>
            <dd className="inline" translate="no">{DATA_PROCESSING_ADDENDUM.lastUpdated}</dd>
          </div>
          <div>
            <dt className="inline font-semibold text-foreground">{m.legal_dpa_meta_version_label()} </dt>
            <dd className="inline" translate="no">{DATA_PROCESSING_ADDENDUM.version}</dd>
          </div>
          <div>
            <dt className="inline font-semibold text-foreground">{m.legal_dpa_meta_importer_label()} </dt>
            <dd className="inline">
              <span translate="no">{DATA_PROCESSING_ADDENDUM.entityName}</span>{" "}
              {m.legal_dpa_meta_importer_dba_prefix()}
              <strong>Alook</strong>
              {m.legal_dpa_meta_importer_dba_suffix()}
              <code className="font-mono text-xs">{DATA_PROCESSING_ADDENDUM.uen}</code>
            </dd>
          </div>
          <div>
            <dt className="inline font-semibold text-foreground">{m.legal_dpa_meta_address_label()} </dt>
            <dd className="inline" translate="no">{DATA_PROCESSING_ADDENDUM.registeredAddress}</dd>
          </div>
          <div>
            <dt className="inline font-semibold text-foreground">{m.legal_dpa_meta_contact_label()} </dt>
            <dd className="inline"><SecurityEmailLink /></dd>
          </div>
        </dl>
      </div>

      <nav aria-label={m.legal_dpa_jump_nav_aria()} className="mb-12 flex flex-wrap gap-2 print:hidden">
        {jumpLinks.map((item) => (
          <a key={item.href} href={item.href} className={chipClass}>{item.label}</a>
        ))}
      </nav>

      <div className={cn(
        "prose prose-neutral max-w-prose space-y-8 text-base leading-relaxed",
        "dark:prose-invert print:max-w-none",
      )}>
        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">{m.legal_dpa_s1_heading()}</h2>
          <p className="text-foreground/80">
            {m.legal_dpa_s1_p1_prefix()}
            <a href="/terms" className={linkClass} translate="no">https://alook.ai/terms</a>
            {m.legal_dpa_s1_p1_suffix()}
          </p>
          <p className="mt-4 text-foreground/80">{m.legal_dpa_s1_p2()}</p>
          <p className="mt-4 text-foreground/80">{m.legal_dpa_s1_p3()}</p>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">{m.legal_dpa_s2_heading()}</h2>
          <p className="text-foreground/80">{m.legal_dpa_s2_intro()}</p>
          <ul className="mt-3 list-disc space-y-2 pl-6 text-foreground/80">
            <li><strong>{m.legal_dpa_s2_def_laws_term()}</strong>{m.legal_dpa_s2_def_laws_body()}</li>
            <li><strong>{m.legal_dpa_s2_def_gdpr_terms()}</strong>{m.legal_dpa_s2_def_gdpr_body()}</li>
            <li>
              <strong>{m.legal_dpa_s2_def_cpd_term()}</strong>
              {m.legal_dpa_s2_def_cpd_prefix()}
              <a href="#annex-i" className={linkClass}><strong>{m.legal_dpa_jump_annex_i()}</strong></a>
              {"."}
            </li>
            <li><strong>{m.legal_dpa_s2_def_eea_term()}</strong>{m.legal_dpa_s2_def_eea_body()}</li>
            <li>
              <strong>{m.legal_dpa_s2_def_sccs_term()}</strong>
              {m.legal_dpa_s2_def_sccs_prefix()}
              <a
                href="https://eur-lex.europa.eu/eli/dec_impl/2021/914/oj"
                target="_blank"
                rel="noopener noreferrer"
                className={linkClass}
                translate="no"
              >
                https://eur-lex.europa.eu/eli/dec_impl/2021/914/oj
              </a>
              {m.legal_dpa_s2_def_sccs_suffix()}
            </li>
            <li><strong>{m.legal_dpa_s2_def_transfer_term()}</strong>{m.legal_dpa_s2_def_transfer_body()}</li>
            <li><strong>{m.legal_dpa_s2_def_sub_term()}</strong>{m.legal_dpa_s2_def_sub_body()}</li>
            <li><strong>{m.legal_dpa_s2_def_uk_term()}</strong>{m.legal_dpa_s2_def_uk_body()}</li>
          </ul>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">{m.legal_dpa_s3_heading()}</h2>
          <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_s3_1_heading()}</h3>
          <p className="text-foreground/80">{m.legal_dpa_s3_1_body()}</p>
          <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_s3_2_heading()}</h3>
          <p className="text-foreground/80">
            {m.legal_dpa_s3_2_prefix()}
            <a href="/privacy" className={linkClass} translate="no">https://alook.ai/privacy</a>
            {m.legal_dpa_s3_2_suffix()}
          </p>
          <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_s3_3_heading()}</h3>
          <p className="text-foreground/80">{m.legal_dpa_s3_3_intro()}</p>
          <ol className="mt-3 list-decimal space-y-2 pl-6 text-foreground/80">
            <li>{m.legal_dpa_s3_3_item_1()}</li>
            <li>{m.legal_dpa_s3_3_item_2()}</li>
            <li>{m.legal_dpa_s3_3_item_3()}</li>
          </ol>
          <p className="mt-4 text-foreground/80">{m.legal_dpa_s3_3_footer()}</p>
          <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_s3_4_heading()}</h3>
          <p className="text-foreground/80">{m.legal_dpa_s3_4_body()}</p>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">{m.legal_dpa_s4_heading()}</h2>
          <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_s4_1_heading()}</h3>
          <p className="text-foreground/80">{m.legal_dpa_s4_1_body()}</p>
          <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_s4_2_heading()}</h3>
          <p className="text-foreground/80">
            {m.legal_dpa_s4_2_prefix()}
            <a href="#annex-ii" className={linkClass}><strong>{m.legal_dpa_jump_annex_ii()}</strong></a>
            {m.legal_dpa_s4_2_suffix()}
          </p>
          <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_s4_3_heading()}</h3>
          <p className="text-foreground/80">{m.legal_dpa_s4_3_intro()}</p>
          <ol className="mt-3 list-decimal space-y-2 pl-6 text-foreground/80">
            <li>{m.legal_dpa_s4_3_item_1()}</li>
            <li>{m.legal_dpa_s4_3_item_2_prefix()}<SecurityEmailLink />{m.legal_dpa_s4_3_item_2_suffix()}</li>
            <li>{m.legal_dpa_s4_3_item_3()}</li>
            <li>{m.legal_dpa_s4_3_item_4()}</li>
          </ol>
          <p className="mt-4 text-foreground/80">{m.legal_dpa_s4_3_footer()}</p>
        </section>

        <section id="sub-processors" className="scroll-mt-24">
          <h2 className="mt-10 mb-4 text-xl font-semibold">{m.legal_dpa_s5_heading()}</h2>
          <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_s5_1_heading()}</h3>
          <p className="text-foreground/80">
            {m.legal_dpa_s5_1_prefix()}
            <a href="#annex-iii" className={linkClass}><strong>{m.legal_dpa_jump_annex_iii()}</strong></a>
            {m.legal_dpa_s5_1_suffix()}
          </p>
          <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_s5_2_heading()}</h3>
          <p className="text-foreground/80">{m.legal_dpa_s5_2_body()}</p>
          <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_s5_3_heading()}</h3>
          <p className="text-foreground/80">
            {m.legal_dpa_s5_3_p1_prefix()}
            <a href="/dpa" className={linkClass} translate="no">https://alook.ai/dpa</a>
            {m.legal_dpa_s5_3_p1_mid()}
            <SecurityEmailLink />
            {m.legal_dpa_s5_3_p1_suffix()}
          </p>
          <p className="mt-4 text-foreground/80">
            {m.legal_dpa_s5_3_p2_prefix()}
            <SecurityEmailLink />
            {m.legal_dpa_s5_3_p2_suffix()}
          </p>
          <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_s5_4_heading()}</h3>
          <p className="text-foreground/80">{m.legal_dpa_s5_4_body()}</p>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">{m.legal_dpa_s6_heading()}</h2>
          <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_s6_1_heading()}</h3>
          <p className="text-foreground/80">{m.legal_dpa_s6_1_body()}</p>
          <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_s6_2_heading()}</h3>
          <p className="text-foreground/80">{m.legal_dpa_s6_2_body()}</p>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">{m.legal_dpa_s7_heading()}</h2>
          <p className="text-foreground/80">{m.legal_dpa_s7_p1()}</p>
          <p className="mt-4 text-foreground/80">{m.legal_dpa_s7_p2()}</p>
          <ol className="mt-3 list-decimal space-y-2 pl-6 text-foreground/80">
            <li><strong>{m.legal_dpa_s7_item_1_lead()}</strong>{m.legal_dpa_s7_item_1_body()}</li>
            <li><strong>{m.legal_dpa_s7_item_2_lead()}</strong>{m.legal_dpa_s7_item_2_body()}</li>
            <li>
              <strong>{m.legal_dpa_s7_item_3_lead()}</strong>
              {m.legal_dpa_s7_item_3_prefix()}
              <a href="/privacy" className={linkClass} translate="no">https://alook.ai/privacy</a>
              {m.legal_dpa_s7_item_3_suffix()}
            </li>
          </ol>
          <p className="mt-4 text-foreground/80">{m.legal_dpa_s7_footer()}</p>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">{m.legal_dpa_s8_heading()}</h2>
          <p className="text-foreground/80">{m.legal_dpa_s8_p1()}</p>
          <p className="mt-4 text-foreground/80">{m.legal_dpa_s8_p2()}</p>
          <ol className="mt-3 list-decimal space-y-2 pl-6 text-foreground/80">
            <li>{m.legal_dpa_s8_item_1_prefix()}<SecurityEmailLink />{m.legal_dpa_s8_item_1_suffix()}</li>
            <li>{m.legal_dpa_s8_item_2()}</li>
            <li>{m.legal_dpa_s8_item_3()}</li>
            <li>{m.legal_dpa_s8_item_4()}</li>
          </ol>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">{m.legal_dpa_s9_heading()}</h2>
          <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_s9_1_heading()}</h3>
          <p className="text-foreground/80">{m.legal_dpa_s9_1_intro()}</p>
          <ul className="mt-3 list-disc space-y-2 pl-6 text-foreground/80">
            {sccClauses.map(([lead, body]) => <li key={lead}><strong>{lead}</strong>{body}</li>)}
          </ul>
          <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_s9_2_heading()}</h3>
          <p className="text-foreground/80">{m.legal_dpa_s9_2_intro()}</p>
          <ul className="mt-3 list-disc space-y-2 pl-6 text-foreground/80">
            {sccClarifications.map(([lead, body]) => <li key={lead}><strong>{lead}</strong>{body}</li>)}
          </ul>
          <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_s9_3_heading()}</h3>
          <p className="text-foreground/80">{m.legal_dpa_s9_3_intro()}</p>
          <ul className="mt-3 list-disc space-y-2 pl-6 text-foreground/80">
            {ukTables.map(([lead, body]) => <li key={lead}><strong>{lead}</strong>{body}</li>)}
          </ul>
          <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_s9_4_heading()}</h3>
          <p className="text-foreground/80">{m.legal_dpa_s9_4_intro()}</p>
          <ul className="mt-3 list-disc space-y-2 pl-6 text-foreground/80">
            <li>{m.legal_dpa_s9_4_item_1()}</li>
            <li>{m.legal_dpa_s9_4_item_2()}</li>
            <li>{m.legal_dpa_s9_4_item_3()}</li>
            <li>{m.legal_dpa_s9_4_item_4()}</li>
          </ul>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">{m.legal_dpa_s10_heading()}</h2>
          <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_s10_1_heading()}</h3>
          <p className="text-foreground/80">{m.legal_dpa_s10_1_body()}</p>
          <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_s10_2_heading()}</h3>
          <p className="text-foreground/80">{m.legal_dpa_s10_2_body()}</p>
          <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_s10_3_heading()}</h3>
          <p className="text-foreground/80">{m.legal_dpa_s10_3_body()}</p>
        </section>

        <DpaAnnexes />
      </div>
    </div>
  )
}

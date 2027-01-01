import { Fragment, type ReactNode } from "react"
import { common_email } from "#paraglide/messages/common_email"
import { common_label_name } from "#paraglide/messages/common_label_name"
import { community_members_role_menu } from "#paraglide/messages/community_members_role_menu"
import { legal_dpa_a1_a_heading } from "#paraglide/messages/legal_dpa_a1_a_heading"
import { legal_dpa_a1_b_data } from "#paraglide/messages/legal_dpa_a1_b_data"
import { legal_dpa_a1_b_excluded } from "#paraglide/messages/legal_dpa_a1_b_excluded"
import { legal_dpa_a1_b_freq } from "#paraglide/messages/legal_dpa_a1_b_freq"
import { legal_dpa_a1_b_heading } from "#paraglide/messages/legal_dpa_a1_b_heading"
import { legal_dpa_a1_b_nature } from "#paraglide/messages/legal_dpa_a1_b_nature"
import { legal_dpa_a1_b_purpose } from "#paraglide/messages/legal_dpa_a1_b_purpose"
import { legal_dpa_a1_b_retention } from "#paraglide/messages/legal_dpa_a1_b_retention"
import { legal_dpa_a1_b_sensitive } from "#paraglide/messages/legal_dpa_a1_b_sensitive"
import { legal_dpa_a1_b_sub } from "#paraglide/messages/legal_dpa_a1_b_sub"
import { legal_dpa_a1_b_subjects } from "#paraglide/messages/legal_dpa_a1_b_subjects"
import { legal_dpa_a1_c_body } from "#paraglide/messages/legal_dpa_a1_c_body"
import { legal_dpa_a1_c_heading } from "#paraglide/messages/legal_dpa_a1_c_heading"
import { legal_dpa_a1_exporter_activities } from "#paraglide/messages/legal_dpa_a1_exporter_activities"
import { legal_dpa_a1_exporter_address } from "#paraglide/messages/legal_dpa_a1_exporter_address"
import { legal_dpa_a1_exporter_contact } from "#paraglide/messages/legal_dpa_a1_exporter_contact"
import { legal_dpa_a1_exporter_heading } from "#paraglide/messages/legal_dpa_a1_exporter_heading"
import { legal_dpa_a1_exporter_name } from "#paraglide/messages/legal_dpa_a1_exporter_name"
import { legal_dpa_a1_exporter_role } from "#paraglide/messages/legal_dpa_a1_exporter_role"
import { legal_dpa_a1_field_activities } from "#paraglide/messages/legal_dpa_a1_field_activities"
import { legal_dpa_a1_field_address } from "#paraglide/messages/legal_dpa_a1_field_address"
import { legal_dpa_a1_field_contact } from "#paraglide/messages/legal_dpa_a1_field_contact"
import { legal_dpa_a1_heading } from "#paraglide/messages/legal_dpa_a1_heading"
import { legal_dpa_a1_importer_activities } from "#paraglide/messages/legal_dpa_a1_importer_activities"
import { legal_dpa_a1_importer_contact } from "#paraglide/messages/legal_dpa_a1_importer_contact"
import { legal_dpa_a1_importer_role } from "#paraglide/messages/legal_dpa_a1_importer_role"
import { legal_dpa_a2_1_a } from "#paraglide/messages/legal_dpa_a2_1_a"
import { legal_dpa_a2_1_b } from "#paraglide/messages/legal_dpa_a2_1_b"
import { legal_dpa_a2_1_lead } from "#paraglide/messages/legal_dpa_a2_1_lead"
import { legal_dpa_a2_2_a } from "#paraglide/messages/legal_dpa_a2_2_a"
import { legal_dpa_a2_2_b } from "#paraglide/messages/legal_dpa_a2_2_b"
import { legal_dpa_a2_2_lead } from "#paraglide/messages/legal_dpa_a2_2_lead"
import { legal_dpa_a2_3_a } from "#paraglide/messages/legal_dpa_a2_3_a"
import { legal_dpa_a2_3_b } from "#paraglide/messages/legal_dpa_a2_3_b"
import { legal_dpa_a2_3_c } from "#paraglide/messages/legal_dpa_a2_3_c"
import { legal_dpa_a2_3_lead } from "#paraglide/messages/legal_dpa_a2_3_lead"
import { legal_dpa_a2_4_a } from "#paraglide/messages/legal_dpa_a2_4_a"
import { legal_dpa_a2_4_lead } from "#paraglide/messages/legal_dpa_a2_4_lead"
import { legal_dpa_a2_5_a } from "#paraglide/messages/legal_dpa_a2_5_a"
import { legal_dpa_a2_5_lead } from "#paraglide/messages/legal_dpa_a2_5_lead"
import { legal_dpa_a2_6_a } from "#paraglide/messages/legal_dpa_a2_6_a"
import { legal_dpa_a2_6_b } from "#paraglide/messages/legal_dpa_a2_6_b"
import { legal_dpa_a2_6_lead } from "#paraglide/messages/legal_dpa_a2_6_lead"
import { legal_dpa_a2_7_a } from "#paraglide/messages/legal_dpa_a2_7_a"
import { legal_dpa_a2_7_b } from "#paraglide/messages/legal_dpa_a2_7_b"
import { legal_dpa_a2_7_lead } from "#paraglide/messages/legal_dpa_a2_7_lead"
import { legal_dpa_a2_8_a } from "#paraglide/messages/legal_dpa_a2_8_a"
import { legal_dpa_a2_8_lead } from "#paraglide/messages/legal_dpa_a2_8_lead"
import { legal_dpa_a2_heading } from "#paraglide/messages/legal_dpa_a2_heading"
import { legal_dpa_a2_intro } from "#paraglide/messages/legal_dpa_a2_intro"
import { legal_dpa_a3_col_location } from "#paraglide/messages/legal_dpa_a3_col_location"
import { legal_dpa_a3_col_name } from "#paraglide/messages/legal_dpa_a3_col_name"
import { legal_dpa_a3_col_purpose } from "#paraglide/messages/legal_dpa_a3_col_purpose"
import { legal_dpa_a3_col_safeguard } from "#paraglide/messages/legal_dpa_a3_col_safeguard"
import { legal_dpa_a3_heading } from "#paraglide/messages/legal_dpa_a3_heading"
import { legal_dpa_a3_intro } from "#paraglide/messages/legal_dpa_a3_intro"
import { legal_dpa_a3_note } from "#paraglide/messages/legal_dpa_a3_note"
import { legal_dpa_eu_sccs_link_label } from "#paraglide/messages/legal_dpa_eu_sccs_link_label"
import { legal_dpa_exec_del_date_label } from "#paraglide/messages/legal_dpa_exec_del_date_label"
import { legal_dpa_exec_del_date_placeholder } from "#paraglide/messages/legal_dpa_exec_del_date_placeholder"
import { legal_dpa_exec_event_ref_label } from "#paraglide/messages/legal_dpa_exec_event_ref_label"
import { legal_dpa_exec_event_ref_placeholder } from "#paraglide/messages/legal_dpa_exec_event_ref_placeholder"
import { legal_dpa_exec_exporter_col } from "#paraglide/messages/legal_dpa_exec_exporter_col"
import { legal_dpa_exec_field_date } from "#paraglide/messages/legal_dpa_exec_field_date"
import { legal_dpa_exec_field_entity } from "#paraglide/messages/legal_dpa_exec_field_entity"
import { legal_dpa_exec_field_signatory } from "#paraglide/messages/legal_dpa_exec_field_signatory"
import { legal_dpa_exec_field_signature } from "#paraglide/messages/legal_dpa_exec_field_signature"
import { legal_dpa_exec_field_title } from "#paraglide/messages/legal_dpa_exec_field_title"
import { legal_dpa_exec_heading } from "#paraglide/messages/legal_dpa_exec_heading"
import { legal_dpa_exec_importer_col } from "#paraglide/messages/legal_dpa_exec_importer_col"
import { legal_dpa_exec_importer_title } from "#paraglide/messages/legal_dpa_exec_importer_title"
import { legal_dpa_exec_intro } from "#paraglide/messages/legal_dpa_exec_intro"
import { legal_dpa_exec_placeholder_address } from "#paraglide/messages/legal_dpa_exec_placeholder_address"
import { legal_dpa_exec_placeholder_date } from "#paraglide/messages/legal_dpa_exec_placeholder_date"
import { legal_dpa_exec_placeholder_email } from "#paraglide/messages/legal_dpa_exec_placeholder_email"
import { legal_dpa_exec_placeholder_entity } from "#paraglide/messages/legal_dpa_exec_placeholder_entity"
import { legal_dpa_exec_placeholder_name } from "#paraglide/messages/legal_dpa_exec_placeholder_name"
import { legal_dpa_exec_placeholder_title } from "#paraglide/messages/legal_dpa_exec_placeholder_title"
import { legal_dpa_exec_signature_slot_aria } from "#paraglide/messages/legal_dpa_exec_signature_slot_aria"
import { legal_dpa_footer_label } from "#paraglide/messages/legal_dpa_footer_label"
import { legal_dpa_meta_address_label } from "#paraglide/messages/legal_dpa_meta_address_label"
import { legal_dpa_meta_importer_dba_prefix } from "#paraglide/messages/legal_dpa_meta_importer_dba_prefix"
import { legal_dpa_meta_importer_dba_suffix } from "#paraglide/messages/legal_dpa_meta_importer_dba_suffix"
import { legal_privacy_title } from "#paraglide/messages/legal_privacy_title"
import { legal_terms_title } from "#paraglide/messages/legal_terms_title"
import {
  AUTHORIZED_SUB_PROCESSORS,
  DATA_PROCESSING_ADDENDUM,
  LEGAL_LINK_CLASS,
} from "@/lib/dpa"

export type DpaRow = readonly [label: string, value: ReactNode, mode?: "mono" | "no" | "block"]

const CARD = "rounded-xl bg-muted/40 p-5 print:break-inside-avoid"
const EUR_LEX = "https://eur-lex.europa.eu/eli/dec_impl/2021/914/oj"

interface InlineHrefSpec {
  readonly href: string
  readonly label?: () => string
  readonly external?: boolean
  readonly strong?: boolean
  readonly noTranslate?: boolean
}

const INLINE_HREFS: Readonly<Record<string, InlineHrefSpec>> = {
  "https://alook.ai/terms": { href: "/terms", label: legal_terms_title },
  "https://alook.ai/privacy": { href: "/privacy", label: legal_privacy_title },
  "https://alook.ai/dpa": { href: "/dpa", label: legal_dpa_footer_label },
  [EUR_LEX]: { href: EUR_LEX, label: legal_dpa_eu_sccs_link_label, external: true },
  "security@alook.ai": { href: `mailto:${DATA_PROCESSING_ADDENDUM.securityEmail}`, noTranslate: true },
  "Annex I": { href: "#annex-i", strong: true },
  "Annex II": { href: "#annex-ii", strong: true },
  "Annex III": { href: "#annex-iii", strong: true },
  "附件一": { href: "#annex-i", strong: true }, // cjk-fixture
  "附件二": { href: "#annex-ii", strong: true }, // cjk-fixture
  "附件三": { href: "#annex-iii", strong: true }, // cjk-fixture
  "別紙 I": { href: "#annex-i", strong: true }, // cjk-fixture
  "別紙 II": { href: "#annex-ii", strong: true }, // cjk-fixture
  "別紙 III": { href: "#annex-iii", strong: true }, // cjk-fixture
  "부록 I": { href: "#annex-i", strong: true }, // cjk-fixture
  "부록 II": { href: "#annex-ii", strong: true }, // cjk-fixture
  "부록 III": { href: "#annex-iii", strong: true }, // cjk-fixture
}

const TOKEN_RE = new RegExp(
  `(${[
    "https://alook\\.ai/(?:terms|privacy|dpa)",
    "https://eur-lex\\.europa\\.eu/eli/dec_impl/2021/914/oj",
    "security@alook\\.ai",
    "\\bAnnex (?:III|II|I)(?!\\.[A-Z])\\b",
    "附件(?:三|二|一)", // cjk-fixture
    "別紙 (?:III|II|I)(?!\\.[A-Z])", // cjk-fixture
    "부록 (?:III|II|I)(?!\\.[A-Z])", // cjk-fixture
  ].join("|")})`,
  "g",
)

export function DpaRichText({ text, lead = "none" }: {
  text: string
  lead?: "none" | "colon" | "def"
}) {
  if (lead === "colon") {
    const enIdx = text.indexOf(": ")
    const zhIdx = text.indexOf("\uFF1A")
    if (enIdx > 0 && (zhIdx < 0 || enIdx < zhIdx)) {
      return <><strong>{text.slice(0, enIdx + 1)}</strong> <DpaRichText text={text.slice(enIdx + 2)} /></>
    }
    if (zhIdx > 0) {
      return <><strong>{text.slice(0, zhIdx + 1)}</strong><DpaRichText text={text.slice(zhIdx + 1)} /></>
    }
  } else if (lead === "def") {
    // cjk-fixture: matches English, zh-CN/zh-TW, ja, and ko definition verbs/particles
    const match = /\s+(?:means|have)\s+|(?:係指|均具有?|指|とは、|は、)|(?<=["」])(?:은|는)\s+/.exec(text) // cjk-fixture
    if (match && match.index > 0) {
      return <><strong>{text.slice(0, match.index)}</strong><DpaRichText text={text.slice(match.index)} /></>
    }
  }
  return (
    <>
      {text.split(TOKEN_RE).map((part, idx) => {
        const spec = INLINE_HREFS[part]
        if (!spec) return <Fragment key={idx}>{part}</Fragment>
        const label = spec.label ? spec.label() : part
        return (
          <a
            key={idx}
            href={spec.href}
            className={LEGAL_LINK_CLASS}
            translate={spec.noTranslate ? "no" : undefined}
            target={spec.external ? "_blank" : undefined}
            rel={spec.external ? "noopener noreferrer" : undefined}
          >
            {spec.strong ? <strong>{label}</strong> : label}
          </a>
        )
      })}
    </>
  )
}

export function DpaEntityValue() {
  return (
    <>
      <span translate="no">{DATA_PROCESSING_ADDENDUM.entityName}</span>{" "}
      {legal_dpa_meta_importer_dba_prefix()}
      <strong translate="no">Alook</strong>
      {legal_dpa_meta_importer_dba_suffix()}
      <code className="font-mono text-sm">{DATA_PROCESSING_ADDENDUM.uen}</code>
    </>
  )
}

export function DpaFieldList({ rows, className = "space-y-2 text-sm text-foreground/80" }: {
  rows: readonly DpaRow[]
  className?: string
}) {
  return (
    <dl className={className}>
      {rows.map(([label, value, mode]) => (
        <div key={label}>
          <dt className="inline font-medium text-foreground">
            {label.endsWith("\uFF1A") ? label : `${label} `}
          </dt>
          <dd
            className={mode === "block" ? "mt-1.5 block" : mode === "mono" ? "inline font-mono text-xs" : "inline"}
            translate={mode === "no" ? "no" : undefined}
          >
            {value}
          </dd>
        </div>
      ))}
    </dl>
  )
}

function zipRows(
  labels: readonly string[],
  values: ReadonlyArray<readonly [ReactNode, DpaRow[2]?]>,
): DpaRow[] {
  return labels.map((label, idx) => [label, values[idx]![0], values[idx]![1]])
}

function PartyCard({ heading, rows }: { heading: string; rows: readonly DpaRow[] }) {
  return (
    <div className={CARD}>
      <p className="mb-3 font-semibold text-foreground">{heading}</p>
      <DpaFieldList rows={rows} />
    </div>
  )
}

export function DpaAnnexes() {
  const sigSlot = (
    <span
      className="block h-8 w-full rounded-md bg-background/70"
      role="img"
      aria-label={legal_dpa_exec_signature_slot_aria()}
    />
  )
  const transfers = [
    legal_dpa_a1_b_subjects(), legal_dpa_a1_b_data(), legal_dpa_a1_b_sensitive(),
    legal_dpa_a1_b_excluded(), legal_dpa_a1_b_freq(), legal_dpa_a1_b_nature(),
    legal_dpa_a1_b_purpose(), legal_dpa_a1_b_retention(), legal_dpa_a1_b_sub(),
  ]
  const toms = [
    [legal_dpa_a2_1_lead(), [legal_dpa_a2_1_a(), legal_dpa_a2_1_b()]],
    [legal_dpa_a2_2_lead(), [legal_dpa_a2_2_a(), legal_dpa_a2_2_b()]],
    [legal_dpa_a2_3_lead(), [legal_dpa_a2_3_a(), legal_dpa_a2_3_b(), legal_dpa_a2_3_c()]],
    [legal_dpa_a2_4_lead(), [legal_dpa_a2_4_a()]],
    [legal_dpa_a2_5_lead(), [legal_dpa_a2_5_a()]],
    [legal_dpa_a2_6_lead(), [legal_dpa_a2_6_a(), legal_dpa_a2_6_b()]],
    [legal_dpa_a2_7_lead(), [legal_dpa_a2_7_a(), legal_dpa_a2_7_b()]],
    [legal_dpa_a2_8_lead(), [legal_dpa_a2_8_a()]],
  ] as const
  const dpa = DATA_PROCESSING_ADDENDUM
  const colon = legal_dpa_a1_field_address().endsWith("\uff1a") ? "\uff1a" : ":"
  const partyLabels = [
    `${common_label_name()}${colon}`, legal_dpa_a1_field_address(), legal_dpa_a1_field_contact(),
    legal_dpa_a1_field_activities(), `${community_members_role_menu()}${colon}`,
  ]
  const execLabels = [
    legal_dpa_exec_field_entity(), legal_dpa_meta_address_label(), legal_dpa_exec_field_signatory(),
    legal_dpa_exec_field_title(), `${common_email()}${colon}`,
    legal_dpa_exec_field_signature(), legal_dpa_exec_field_date(),
  ]
  return (
    <>
      <section id="annex-i" className="scroll-mt-24">
        <h2 className="mt-12 mb-4 text-xl font-semibold">{legal_dpa_a1_heading()}</h2>
        <h3 className="mt-8 mb-4 text-lg font-medium">{legal_dpa_a1_a_heading()}</h3>
        <div className="space-y-4">
          <PartyCard
            heading={legal_dpa_a1_exporter_heading()}
            rows={zipRows(partyLabels, [
              [legal_dpa_a1_exporter_name()],
              [legal_dpa_a1_exporter_address()],
              [legal_dpa_a1_exporter_contact()],
              [legal_dpa_a1_exporter_activities()],
              [legal_dpa_a1_exporter_role()],
            ])}
          />
          <PartyCard
            heading={`${legal_dpa_exec_importer_col()}:`}
            rows={zipRows(partyLabels, [
              [<DpaEntityValue key="entity" />],
              [dpa.registeredAddress, "no"],
              [<DpaRichText key="c" text={legal_dpa_a1_importer_contact()} />],
              [legal_dpa_a1_importer_activities()],
              [legal_dpa_a1_importer_role()],
            ])}
          />
        </div>
        <h3 className="mt-8 mb-3 text-lg font-medium">{legal_dpa_a1_b_heading()}</h3>
        <ul className="mt-3 list-disc space-y-2 pl-6 text-foreground/80">
          {transfers.map((item) => <li key={item}><DpaRichText text={item} lead="colon" /></li>)}
        </ul>
        <h3 className="mt-8 mb-3 text-lg font-medium">{legal_dpa_a1_c_heading()}</h3>
        <p className="text-foreground/80">{legal_dpa_a1_c_body()}</p>
      </section>

      <section id="annex-ii" className="scroll-mt-24">
        <h2 className="mt-12 mb-4 text-xl font-semibold">{legal_dpa_a2_heading()}</h2>
        <p className="text-foreground/80">{legal_dpa_a2_intro()}</p>
        <ol className="mt-4 list-decimal space-y-4 pl-6 text-foreground/80">
          {toms.map(([lead, points]) => (
            <li key={lead}>
              <strong className="text-foreground">{lead}</strong>
              <ul className="mt-2 list-disc space-y-1.5 pl-5">
                {points.map((point) => <li key={point}>{point}</li>)}
              </ul>
            </li>
          ))}
        </ol>
      </section>

      <section id="annex-iii" className="scroll-mt-24">
        <h2 className="mt-12 mb-4 text-xl font-semibold">{legal_dpa_a3_heading()}</h2>
        <p className="text-foreground/80">{legal_dpa_a3_intro()}</p>
        <div className="mt-4 space-y-4">
          {AUTHORIZED_SUB_PROCESSORS.map((item) => (
            <article key={item.name} className={CARD}>
              <dl className="grid gap-3 text-sm sm:grid-cols-2">
                {([
                  [legal_dpa_a3_col_name(), (
                    <>
                      <strong translate="no">{item.name}</strong>
                      {item.affiliates ? <span className="italic text-foreground/80"> {item.affiliates}</span> : null}
                    </>
                  ), true],
                  [legal_dpa_a3_col_location(), item.location, false],
                  [legal_dpa_a3_col_purpose(), item.purpose, false],
                  [legal_dpa_a3_col_safeguard(), item.safeguard, false],
                ] as const).map(([label, value, primary]) => (
                  <div key={label}>
                    <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
                    <dd className={primary ? "mt-1 text-foreground" : "mt-1 text-foreground/80"}>{value}</dd>
                  </div>
                ))}
              </dl>
            </article>
          ))}
        </div>
        <p className="mt-4 rounded-xl bg-muted/30 p-4 text-sm italic text-foreground/80">{legal_dpa_a3_note()}</p>
      </section>

      <section id="execution" className="scroll-mt-24">
        <h2 className="mt-12 mb-4 text-xl font-semibold">{legal_dpa_exec_heading()}</h2>
        <p className="italic text-foreground/80">{legal_dpa_exec_intro()}</p>
        <div className={`mt-4 ${CARD}`}>
          <DpaFieldList
            rows={[
              [legal_dpa_exec_event_ref_label(), legal_dpa_exec_event_ref_placeholder(), "mono"],
              [legal_dpa_exec_del_date_label(), legal_dpa_exec_del_date_placeholder(), "mono"],
            ]}
          />
        </div>
        <div className="mt-4 grid gap-4 sm:grid-cols-2 print:grid-cols-2">
          <PartyCard
            heading={legal_dpa_exec_exporter_col()}
            rows={zipRows(execLabels, [
              [legal_dpa_exec_placeholder_entity(), "mono"],
              [legal_dpa_exec_placeholder_address(), "mono"],
              [legal_dpa_exec_placeholder_name(), "mono"],
              [legal_dpa_exec_placeholder_title(), "mono"],
              [legal_dpa_exec_placeholder_email(), "mono"],
              [sigSlot, "block"],
              [legal_dpa_exec_placeholder_date(), "mono"],
            ])}
          />
          <PartyCard
            heading={legal_dpa_exec_importer_col()}
            rows={zipRows(execLabels, [
              [dpa.entityName, "no"],
              [dpa.registeredAddress, "no"],
              [dpa.signatoryName, "no"],
              [legal_dpa_exec_importer_title()],
              [<DpaRichText key="m" text={dpa.securityEmail} />],
              [sigSlot, "block"],
              [legal_dpa_exec_placeholder_date(), "mono"],
            ])}
          />
        </div>
      </section>
    </>
  )
}

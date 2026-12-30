import { Fragment, type ReactNode } from "react"
import * as m from "#paraglide/messages"
import {
  AUTHORIZED_SUB_PROCESSORS,
  DATA_PROCESSING_ADDENDUM,
  LEGAL_LINK_CLASS,
} from "@/lib/dpa"

export type DpaRow = readonly [label: string, value: ReactNode, mode?: "mono" | "no" | "block"]

const CARD = "rounded-xl bg-muted/40 p-5 print:break-inside-avoid"
const EUR_LEX = "https://eur-lex.europa.eu/eli/dec_impl/2021/914/oj"

const INLINE_HREFS: Readonly<Record<string, { href: string; external?: boolean; strong?: boolean }>> = {
  "https://alook.ai/terms": { href: "/terms" },
  "https://alook.ai/privacy": { href: "/privacy" },
  "https://alook.ai/dpa": { href: "/dpa" },
  [EUR_LEX]: { href: EUR_LEX, external: true },
  "security@alook.ai": { href: `mailto:${DATA_PROCESSING_ADDENDUM.securityEmail}` },
  "Annex I": { href: "#annex-i", strong: true },
  "Annex II": { href: "#annex-ii", strong: true },
  "Annex III": { href: "#annex-iii", strong: true },
}

const TOKEN_RE = new RegExp(
  `(${[
    "https://alook\\.ai/(?:terms|privacy|dpa)",
    "https://eur-lex\\.europa\\.eu/eli/dec_impl/2021/914/oj",
    "security@alook\\.ai",
    "\\bAnnex (?:III|II|I)(?!\\.)\\b",
  ].join("|")})`,
  "g",
)

export function DpaRichText({ text, lead = "none" }: {
  text: string
  lead?: "none" | "colon" | "def"
}) {
  if (lead === "colon") {
    const idx = text.indexOf(": ")
    if (idx > 0) {
      return <><strong>{text.slice(0, idx + 1)}</strong> <DpaRichText text={text.slice(idx + 2)} /></>
    }
  } else if (lead === "def") {
    const match = /\s+(?:means|have)\s+/.exec(text)
    if (match) {
      return <><strong>{text.slice(0, match.index)}</strong><DpaRichText text={text.slice(match.index)} /></>
    }
  }
  return (
    <>
      {text.split(TOKEN_RE).map((part, idx) => {
        const spec = INLINE_HREFS[part]
        if (!spec) return <Fragment key={idx}>{part}</Fragment>
        return (
          <a
            key={idx}
            href={spec.href}
            className={LEGAL_LINK_CLASS}
            translate={spec.strong ? undefined : "no"}
            target={spec.external ? "_blank" : undefined}
            rel={spec.external ? "noopener noreferrer" : undefined}
          >
            {spec.strong ? <strong>{part}</strong> : part}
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
      {m.legal_dpa_meta_importer_dba_prefix()}
      <strong translate="no">Alook</strong>
      {m.legal_dpa_meta_importer_dba_suffix()}
      <code className="font-mono text-xs">{DATA_PROCESSING_ADDENDUM.uen}</code>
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
          <dt className="inline font-medium text-foreground">{label} </dt>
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
      aria-label={m.legal_dpa_exec_signature_slot_aria()}
    />
  )
  const transfers = [
    m.legal_dpa_a1_b_subjects(), m.legal_dpa_a1_b_data(), m.legal_dpa_a1_b_sensitive(),
    m.legal_dpa_a1_b_excluded(), m.legal_dpa_a1_b_freq(), m.legal_dpa_a1_b_nature(),
    m.legal_dpa_a1_b_purpose(), m.legal_dpa_a1_b_retention(), m.legal_dpa_a1_b_sub(),
  ]
  const toms = [
    [m.legal_dpa_a2_1_lead(), [m.legal_dpa_a2_1_a(), m.legal_dpa_a2_1_b()]],
    [m.legal_dpa_a2_2_lead(), [m.legal_dpa_a2_2_a(), m.legal_dpa_a2_2_b()]],
    [m.legal_dpa_a2_3_lead(), [m.legal_dpa_a2_3_a(), m.legal_dpa_a2_3_b(), m.legal_dpa_a2_3_c()]],
    [m.legal_dpa_a2_4_lead(), [m.legal_dpa_a2_4_a()]],
    [m.legal_dpa_a2_5_lead(), [m.legal_dpa_a2_5_a()]],
    [m.legal_dpa_a2_6_lead(), [m.legal_dpa_a2_6_a(), m.legal_dpa_a2_6_b()]],
    [m.legal_dpa_a2_7_lead(), [m.legal_dpa_a2_7_a(), m.legal_dpa_a2_7_b()]],
    [m.legal_dpa_a2_8_lead(), [m.legal_dpa_a2_8_a()]],
  ] as const
  const dpa = DATA_PROCESSING_ADDENDUM
  const partyLabels = [
    m.legal_dpa_a1_field_name(), m.legal_dpa_a1_field_address(), m.legal_dpa_a1_field_contact(),
    m.legal_dpa_a1_field_activities(), m.legal_dpa_a1_field_role(),
  ]
  const execLabels = [
    m.legal_dpa_exec_field_entity(), m.legal_dpa_meta_address_label(), m.legal_dpa_exec_field_signatory(),
    m.legal_dpa_exec_field_title(), m.legal_dpa_exec_field_email(),
    m.legal_dpa_exec_field_signature(), m.legal_dpa_exec_field_date(),
  ]
  return (
    <>
      <section id="annex-i" className="scroll-mt-24">
        <h2 className="mt-12 mb-4 text-xl font-semibold">{m.legal_dpa_a1_heading()}</h2>
        <h3 className="mt-8 mb-4 text-lg font-medium">{m.legal_dpa_a1_a_heading()}</h3>
        <div className="space-y-4">
          <PartyCard
            heading={m.legal_dpa_a1_exporter_heading()}
            rows={zipRows(partyLabels, [
              [m.legal_dpa_a1_exporter_name()],
              [m.legal_dpa_a1_exporter_address()],
              [m.legal_dpa_a1_exporter_contact()],
              [m.legal_dpa_a1_exporter_activities()],
              [m.legal_dpa_a1_exporter_role()],
            ])}
          />
          <PartyCard
            heading={m.legal_dpa_a1_importer_heading()}
            rows={zipRows(partyLabels, [
              [<DpaEntityValue key="entity" />],
              [dpa.registeredAddress, "no"],
              [<DpaRichText key="c" text={m.legal_dpa_a1_importer_contact()} />],
              [m.legal_dpa_a1_importer_activities()],
              [m.legal_dpa_a1_importer_role()],
            ])}
          />
        </div>
        <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_a1_b_heading()}</h3>
        <ul className="mt-3 list-disc space-y-2 pl-6 text-foreground/80">
          {transfers.map((item) => <li key={item}><DpaRichText text={item} lead="colon" /></li>)}
        </ul>
        <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_a1_c_heading()}</h3>
        <p className="text-foreground/80">{m.legal_dpa_a1_c_body()}</p>
      </section>

      <section id="annex-ii" className="scroll-mt-24">
        <h2 className="mt-12 mb-4 text-xl font-semibold">{m.legal_dpa_a2_heading()}</h2>
        <p className="text-foreground/80">{m.legal_dpa_a2_intro()}</p>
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
        <h2 className="mt-12 mb-4 text-xl font-semibold">{m.legal_dpa_a3_heading()}</h2>
        <p className="text-foreground/80">{m.legal_dpa_a3_intro()}</p>
        <div className="mt-4 space-y-3">
          {AUTHORIZED_SUB_PROCESSORS.map((item) => (
            <article key={item.name} className={CARD}>
              <dl className="grid gap-3 text-sm sm:grid-cols-2">
                {([
                  [m.legal_dpa_a3_col_name(), (
                    <>
                      <strong translate="no">{item.name}</strong>
                      {item.affiliates ? <span className="italic text-foreground/80"> {item.affiliates}</span> : null}
                    </>
                  ), true],
                  [m.legal_dpa_a3_col_location(), item.location, false],
                  [m.legal_dpa_a3_col_purpose(), item.purpose, false],
                  [m.legal_dpa_a3_col_safeguard(), item.safeguard, false],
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
        <p className="mt-4 rounded-xl bg-muted/30 p-4 text-sm italic text-foreground/80">{m.legal_dpa_a3_note()}</p>
      </section>

      <section id="execution" className="scroll-mt-24">
        <h2 className="mt-12 mb-4 text-xl font-semibold">{m.legal_dpa_exec_heading()}</h2>
        <p className="italic text-foreground/80">{m.legal_dpa_exec_intro()}</p>
        <div className={`mt-4 ${CARD}`}>
          <DpaFieldList
            rows={[
              [m.legal_dpa_exec_event_ref_label(), m.legal_dpa_exec_event_ref_placeholder(), "mono"],
              [m.legal_dpa_exec_del_date_label(), m.legal_dpa_exec_del_date_placeholder(), "mono"],
            ]}
          />
        </div>
        <div className="mt-4 grid gap-4 sm:grid-cols-2 print:grid-cols-2">
          <PartyCard
            heading={m.legal_dpa_exec_exporter_col()}
            rows={zipRows(execLabels, [
              [m.legal_dpa_exec_placeholder_entity(), "mono"],
              [m.legal_dpa_exec_placeholder_address(), "mono"],
              [m.legal_dpa_exec_placeholder_name(), "mono"],
              [m.legal_dpa_exec_placeholder_title(), "mono"],
              [m.legal_dpa_exec_placeholder_email(), "mono"],
              [sigSlot, "block"],
              [m.legal_dpa_exec_placeholder_date(), "mono"],
            ])}
          />
          <PartyCard
            heading={m.legal_dpa_exec_importer_col()}
            rows={zipRows(execLabels, [
              [dpa.entityName, "no"],
              [dpa.registeredAddress, "no"],
              [dpa.signatoryName, "no"],
              [m.legal_dpa_exec_importer_title()],
              [<DpaRichText key="m" text={dpa.securityEmail} />],
              [sigSlot, "block"],
              [m.legal_dpa_exec_placeholder_date(), "mono"],
            ])}
          />
        </div>
      </section>
    </>
  )
}

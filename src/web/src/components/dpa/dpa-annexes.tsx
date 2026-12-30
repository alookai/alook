import * as m from "#paraglide/messages"
import { DATA_PROCESSING_ADDENDUM } from "@/lib/dpa"

const linkClass =
  "underline decoration-foreground/30 underline-offset-3 transition-colors hover:decoration-foreground/60"

const cardClass = "rounded-xl bg-muted/40 p-5 print:break-inside-avoid"

function FieldRow({
  label,
  value,
  mono = false,
  translateNo = false,
}: {
  label: string
  value: React.ReactNode
  mono?: boolean
  translateNo?: boolean
}) {
  return (
    <div>
      <dt className="inline font-medium text-foreground">{label} </dt>
      <dd
        className={mono ? "inline font-mono text-xs" : "inline"}
        translate={translateNo ? "no" : undefined}
      >
        {value}
      </dd>
    </div>
  )
}

export function DpaAnnexes() {
  const transferDetails = [
    [m.legal_dpa_a1_b_subjects_lead(), m.legal_dpa_a1_b_subjects_body()],
    [m.legal_dpa_a1_b_data_lead(), m.legal_dpa_a1_b_data_body()],
    [m.legal_dpa_a1_b_sensitive_lead(), m.legal_dpa_a1_b_sensitive_body()],
    [m.legal_dpa_a1_b_excluded_lead(), m.legal_dpa_a1_b_excluded_body()],
    [m.legal_dpa_a1_b_freq_lead(), m.legal_dpa_a1_b_freq_body()],
    [m.legal_dpa_a1_b_nature_lead(), m.legal_dpa_a1_b_nature_body()],
    [m.legal_dpa_a1_b_purpose_lead(), m.legal_dpa_a1_b_purpose_body()],
    [m.legal_dpa_a1_b_retention_lead(), m.legal_dpa_a1_b_retention_body()],
  ] as const

  const toms = [
    [m.legal_dpa_a2_1_lead(), [m.legal_dpa_a2_1_a(), m.legal_dpa_a2_1_b()]],
    [m.legal_dpa_a2_2_lead(), [m.legal_dpa_a2_2_a(), m.legal_dpa_a2_2_b()]],
    [
      m.legal_dpa_a2_3_lead(),
      [m.legal_dpa_a2_3_a(), m.legal_dpa_a2_3_b(), m.legal_dpa_a2_3_c()],
    ],
    [m.legal_dpa_a2_4_lead(), [m.legal_dpa_a2_4_a()]],
    [m.legal_dpa_a2_5_lead(), [m.legal_dpa_a2_5_a()]],
    [m.legal_dpa_a2_6_lead(), [m.legal_dpa_a2_6_a(), m.legal_dpa_a2_6_b()]],
    [m.legal_dpa_a2_7_lead(), [m.legal_dpa_a2_7_a(), m.legal_dpa_a2_7_b()]],
    [m.legal_dpa_a2_8_lead(), [m.legal_dpa_a2_8_a()]],
  ] as const

  const subProcessors = [
    {
      name: "Cloudflare, Inc.",
      affiliates: null,
      location: m.legal_dpa_a3_cf_location(),
      purpose: m.legal_dpa_a3_cf_purpose(),
      safeguard: m.legal_dpa_a3_cf_safeguard(),
    },
    {
      name: "Resend, Inc.",
      affiliates: null,
      location: m.legal_dpa_a3_resend_location(),
      purpose: m.legal_dpa_a3_resend_purpose(),
      safeguard: m.legal_dpa_a3_resend_safeguard(),
    },
    {
      name: "Stripe, Inc.",
      affiliates: m.legal_dpa_a3_stripe_affiliates(),
      location: m.legal_dpa_a3_stripe_location(),
      purpose: m.legal_dpa_a3_stripe_purpose(),
      safeguard: m.legal_dpa_a3_stripe_safeguard(),
    },
  ] as const

  const emailLink = (
    <a
      href={`mailto:${DATA_PROCESSING_ADDENDUM.securityEmail}`}
      className={linkClass}
      translate="no"
    >
      {DATA_PROCESSING_ADDENDUM.securityEmail}
    </a>
  )

  return (
    <>
      <section id="annex-i" className="scroll-mt-24">
        <h2 className="mt-12 mb-4 text-xl font-semibold">{m.legal_dpa_a1_heading()}</h2>

        <h3 className="mt-8 mb-4 text-lg font-medium">{m.legal_dpa_a1_a_heading()}</h3>
        <div className="space-y-4">
          <div className={cardClass}>
            <p className="mb-3 font-semibold text-foreground">{m.legal_dpa_a1_exporter_heading()}</p>
            <dl className="space-y-2 text-sm text-foreground/80">
              <FieldRow label={m.legal_dpa_a1_field_name()} value={m.legal_dpa_a1_exporter_name()} />
              <FieldRow label={m.legal_dpa_a1_field_address()} value={m.legal_dpa_a1_exporter_address()} />
              <FieldRow label={m.legal_dpa_a1_field_contact()} value={m.legal_dpa_a1_exporter_contact()} />
              <FieldRow
                label={m.legal_dpa_a1_field_activities()}
                value={m.legal_dpa_a1_exporter_activities()}
              />
              <FieldRow label={m.legal_dpa_a1_field_role()} value={m.legal_dpa_a1_exporter_role()} />
            </dl>
          </div>
          <div className={cardClass}>
            <p className="mb-3 font-semibold text-foreground">{m.legal_dpa_a1_importer_heading()}</p>
            <dl className="space-y-2 text-sm text-foreground/80">
              <FieldRow
                label={m.legal_dpa_a1_field_name()}
                value={
                  <>
                    <span translate="no">{DATA_PROCESSING_ADDENDUM.entityName}</span>{" "}
                    {m.legal_dpa_meta_importer_dba_prefix()}
                    <strong>Alook</strong>
                    {m.legal_dpa_meta_importer_dba_suffix()}
                    <code className="font-mono text-xs">{DATA_PROCESSING_ADDENDUM.uen}</code>
                  </>
                }
              />
              <FieldRow
                label={m.legal_dpa_a1_field_address()}
                value={DATA_PROCESSING_ADDENDUM.registeredAddress}
                translateNo
              />
              <FieldRow
                label={m.legal_dpa_a1_field_contact()}
                value={
                  <>
                    {m.legal_dpa_a1_importer_contact_prefix()}
                    {emailLink}
                    {m.legal_dpa_a1_importer_contact_suffix()}
                  </>
                }
              />
              <FieldRow
                label={m.legal_dpa_a1_field_activities()}
                value={m.legal_dpa_a1_importer_activities()}
              />
              <FieldRow label={m.legal_dpa_a1_field_role()} value={m.legal_dpa_a1_importer_role()} />
            </dl>
          </div>
        </div>

        <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_dpa_a1_b_heading()}</h3>
        <ul className="mt-3 list-disc space-y-2 pl-6 text-foreground/80">
          {transferDetails.map(([lead, body]) => (
            <li key={lead}><strong>{lead}</strong>{body}</li>
          ))}
          <li>
            <strong>{m.legal_dpa_a1_b_sub_lead()}</strong>
            {m.legal_dpa_a1_b_sub_prefix()}
            <a href="#annex-iii" className={linkClass}>
              <strong>{m.legal_dpa_jump_annex_iii()}</strong>
            </a>
            {m.legal_dpa_a1_b_sub_suffix()}
          </li>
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
          {subProcessors.map((item) => (
            <article key={item.name} className={cardClass}>
              <dl className="grid gap-3 text-sm sm:grid-cols-2">
                <div>
                  <dt className="text-xs font-medium text-muted-foreground">
                    {m.legal_dpa_a3_col_name()}
                  </dt>
                  <dd className="mt-1 text-foreground">
                    <strong translate="no">{item.name}</strong>
                    {item.affiliates ? (
                      <span className="italic text-foreground/80"> {item.affiliates}</span>
                    ) : null}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs font-medium text-muted-foreground">
                    {m.legal_dpa_a3_col_location()}
                  </dt>
                  <dd className="mt-1 text-foreground/80">{item.location}</dd>
                </div>
                <div>
                  <dt className="text-xs font-medium text-muted-foreground">
                    {m.legal_dpa_a3_col_purpose()}
                  </dt>
                  <dd className="mt-1 text-foreground/80">{item.purpose}</dd>
                </div>
                <div>
                  <dt className="text-xs font-medium text-muted-foreground">
                    {m.legal_dpa_a3_col_safeguard()}
                  </dt>
                  <dd className="mt-1 text-foreground/80">{item.safeguard}</dd>
                </div>
              </dl>
            </article>
          ))}
        </div>
        <p className="mt-4 rounded-xl bg-muted/30 p-4 text-sm italic text-foreground/80">
          {m.legal_dpa_a3_note()}
        </p>
      </section>

      <section id="execution" className="scroll-mt-24">
        <h2 className="mt-12 mb-4 text-xl font-semibold">{m.legal_dpa_exec_heading()}</h2>
        <p className="italic text-foreground/80">{m.legal_dpa_exec_intro()}</p>
        <div className="mt-4 rounded-xl bg-muted/40 p-5 text-sm text-foreground/80 print:break-inside-avoid">
          <p>
            <strong className="text-foreground">{m.legal_dpa_exec_event_ref_label()}</strong>{" "}
            <code className="font-mono text-xs">{m.legal_dpa_exec_event_ref_placeholder()}</code>
          </p>
          <p className="mt-2">
            <strong className="text-foreground">{m.legal_dpa_exec_del_date_label()}</strong>{" "}
            <code className="font-mono text-xs">{m.legal_dpa_exec_del_date_placeholder()}</code>
          </p>
        </div>
        <div className="mt-4 grid gap-4 sm:grid-cols-2 print:grid-cols-2">
          <div className={cardClass}>
            <p className="mb-3 font-semibold text-foreground">{m.legal_dpa_exec_exporter_col()}</p>
            <dl className="space-y-2 text-sm text-foreground/80">
              <FieldRow
                label={m.legal_dpa_exec_field_entity()}
                value={m.legal_dpa_exec_placeholder_entity()}
                mono
              />
              <FieldRow
                label={m.legal_dpa_meta_address_label()}
                value={m.legal_dpa_exec_placeholder_address()}
                mono
              />
              <FieldRow
                label={m.legal_dpa_exec_field_signatory()}
                value={m.legal_dpa_exec_placeholder_name()}
                mono
              />
              <FieldRow
                label={m.legal_dpa_exec_field_title()}
                value={m.legal_dpa_exec_placeholder_title()}
                mono
              />
              <FieldRow
                label={m.legal_dpa_exec_field_email()}
                value={m.legal_dpa_exec_placeholder_email()}
                mono
              />
              <FieldRow
                label={m.legal_dpa_exec_field_signature()}
                value="___________________________"
                mono
                translateNo
              />
              <FieldRow
                label={m.legal_dpa_exec_field_date()}
                value={m.legal_dpa_exec_placeholder_date()}
                mono
              />
            </dl>
          </div>
          <div className={cardClass}>
            <p className="mb-3 font-semibold text-foreground">{m.legal_dpa_exec_importer_col()}</p>
            <dl className="space-y-2 text-sm text-foreground/80">
              <FieldRow
                label={m.legal_dpa_exec_field_entity()}
                value={DATA_PROCESSING_ADDENDUM.entityName}
                translateNo
              />
              <FieldRow
                label={m.legal_dpa_meta_address_label()}
                value={DATA_PROCESSING_ADDENDUM.registeredAddress}
                translateNo
              />
              <FieldRow
                label={m.legal_dpa_exec_field_signatory()}
                value={DATA_PROCESSING_ADDENDUM.signatoryName}
                translateNo
              />
              <FieldRow
                label={m.legal_dpa_exec_field_title()}
                value={m.legal_dpa_exec_importer_title()}
              />
              <FieldRow label={m.legal_dpa_exec_field_email()} value={emailLink} />
              <FieldRow
                label={m.legal_dpa_exec_field_signature()}
                value="___________________________"
                mono
                translateNo
              />
              <FieldRow
                label={m.legal_dpa_exec_field_date()}
                value={m.legal_dpa_exec_placeholder_date()}
                mono
              />
            </dl>
          </div>
        </div>
      </section>
    </>
  )
}

import * as m from "#paraglide/messages"
import { DATA_PROCESSING_ADDENDUM } from "@/lib/dpa"
import { cn } from "@/lib/utils"
import { DpaAnnexes, DpaEntityValue, DpaFieldList, DpaRichText } from "./dpa-annexes"

interface ClauseBodyData {
  readonly paragraphs?: readonly string[]
  readonly list?: { readonly items: readonly string[]; readonly ordered?: boolean; readonly lead?: "colon" | "def" }
  readonly footer?: string
}

interface ClauseSection extends ClauseBodyData {
  readonly id?: string
  readonly heading: string
  readonly subs?: ReadonlyArray<{ readonly heading: string } & ClauseBodyData>
}

const sub = (
  heading: string,
  paragraphs: readonly string[],
  list?: ClauseBodyData["list"],
  footer?: string,
) => ({ heading, paragraphs, list, footer })

const CHIP = [
  "rounded-lg bg-muted/50 px-3 py-1.5 text-xs font-medium",
  "text-foreground/80 transition-colors hover:bg-muted hover:text-foreground",
].join(" ")

const PROSE = [
  "prose prose-neutral max-w-prose space-y-8 text-base leading-relaxed",
  "dark:prose-invert print:max-w-none",
].join(" ")

function ClauseBody({ paragraphs, list, footer }: ClauseBodyData) {
  const ListTag = list?.ordered ? "ol" : "ul"
  return (
    <>
      {paragraphs?.map((text, idx) => (
        <p key={text} className={idx === 0 ? "text-foreground/80" : "mt-4 text-foreground/80"}>
          <DpaRichText text={text} />
        </p>
      ))}
      {list ? (
        <ListTag className={`mt-3 ${list.ordered ? "list-decimal" : "list-disc"} space-y-2 pl-6 text-foreground/80`}>
          {list.items.map((item) => <li key={item}><DpaRichText text={item} lead={list.lead} /></li>)}
        </ListTag>
      ) : null}
      {footer ? <p className="mt-4 text-foreground/80"><DpaRichText text={footer} /></p> : null}
    </>
  )
}

export function DpaContent({ className }: { className?: string }) {
  const dpa = DATA_PROCESSING_ADDENDUM
  const jumpLinks = [
    ["#sub-processors", m.legal_dpa_jump_subprocessors()],
    ["#annex-i", m.legal_dpa_jump_annex_i()],
    ["#annex-ii", m.legal_dpa_jump_annex_ii()],
    ["#annex-iii", m.legal_dpa_jump_annex_iii()],
    ["#execution", m.legal_dpa_jump_execution()],
  ] as const

  const sections: readonly ClauseSection[] = [
    { heading: m.legal_dpa_s1_heading(), paragraphs: [m.legal_dpa_s1_p1(), m.legal_dpa_s1_p2(), m.legal_dpa_s1_p3()] },
    {
      heading: m.legal_dpa_s2_heading(),
      paragraphs: [m.legal_dpa_s2_intro()],
      list: {
        lead: "def",
        items: [
          m.legal_dpa_s2_def_laws(), m.legal_dpa_s2_def_gdpr(), m.legal_dpa_s2_def_cpd(), m.legal_dpa_s2_def_eea(),
          m.legal_dpa_s2_def_sccs(), m.legal_dpa_s2_def_transfer(), m.legal_dpa_s2_def_sub(), m.legal_dpa_s2_def_uk(),
        ],
      },
    },
    {
      heading: m.legal_dpa_s3_heading(),
      subs: [
        sub(m.legal_dpa_s3_1_heading(), [m.legal_dpa_s3_1_body()]),
        sub(m.legal_dpa_s3_2_heading(), [m.legal_dpa_s3_2_body()]),
        sub(
          m.legal_dpa_s3_3_heading(),
          [m.legal_dpa_s3_3_intro()],
          { ordered: true, items: [m.legal_dpa_s3_3_item_1(), m.legal_dpa_s3_3_item_2(), m.legal_dpa_s3_3_item_3()] },
          m.legal_dpa_s3_3_footer(),
        ),
        sub(m.legal_dpa_s3_4_heading(), [m.legal_dpa_s3_4_body()]),
      ],
    },
    {
      heading: m.legal_dpa_s4_heading(),
      subs: [
        sub(m.legal_dpa_s4_1_heading(), [m.legal_dpa_s4_1_body()]),
        sub(m.legal_dpa_s4_2_heading(), [m.legal_dpa_s4_2_body()]),
        sub(
          m.legal_dpa_s4_3_heading(),
          [m.legal_dpa_s4_3_intro()],
          {
            ordered: true,
            items: [
              m.legal_dpa_s4_3_item_1(), m.legal_dpa_s4_3_item_2(),
              m.legal_dpa_s4_3_item_3(), m.legal_dpa_s4_3_item_4(),
            ],
          },
          m.legal_dpa_s4_3_footer(),
        ),
      ],
    },
    {
      id: "sub-processors",
      heading: m.legal_dpa_s5_heading(),
      subs: [
        sub(m.legal_dpa_s5_1_heading(), [m.legal_dpa_s5_1_body()]),
        sub(m.legal_dpa_s5_2_heading(), [m.legal_dpa_s5_2_body()]),
        sub(m.legal_dpa_s5_3_heading(), [m.legal_dpa_s5_3_p1(), m.legal_dpa_s5_3_p2()]),
        sub(m.legal_dpa_s5_4_heading(), [m.legal_dpa_s5_4_body()]),
      ],
    },
    {
      heading: m.legal_dpa_s6_heading(),
      subs: [
        sub(m.legal_dpa_s6_1_heading(), [m.legal_dpa_s6_1_body()]),
        sub(m.legal_dpa_s6_2_heading(), [m.legal_dpa_s6_2_body()]),
      ],
    },
    {
      heading: m.legal_dpa_s7_heading(),
      paragraphs: [m.legal_dpa_s7_p1(), m.legal_dpa_s7_p2()],
      list: {
        ordered: true,
        lead: "colon",
        items: [m.legal_dpa_s7_item_1(), m.legal_dpa_s7_item_2(), m.legal_dpa_s7_item_3()],
      },
      footer: m.legal_dpa_s7_footer(),
    },
    {
      heading: m.legal_dpa_s8_heading(),
      paragraphs: [m.legal_dpa_s8_p1(), m.legal_dpa_s8_p2()],
      list: {
        ordered: true,
        items: [m.legal_dpa_s8_item_1(), m.legal_dpa_s8_item_2(), m.legal_dpa_s8_item_3(), m.legal_dpa_s8_item_4()],
      },
    },
    {
      heading: m.legal_dpa_s9_heading(),
      subs: [
        sub(m.legal_dpa_s9_1_heading(), [m.legal_dpa_s9_1_intro()], {
          lead: "colon",
          items: [
            m.legal_dpa_s9_1_c7(), m.legal_dpa_s9_1_c9(), m.legal_dpa_s9_1_c11(),
            m.legal_dpa_s9_1_c17(), m.legal_dpa_s9_1_c18(), m.legal_dpa_s9_1_annex(),
          ],
        }),
        sub(m.legal_dpa_s9_2_heading(), [m.legal_dpa_s9_2_intro()], {
          lead: "colon",
          items: [m.legal_dpa_s9_2_del(), m.legal_dpa_s9_2_audit(), m.legal_dpa_s9_2_gov()],
        }),
        sub(m.legal_dpa_s9_3_heading(), [m.legal_dpa_s9_3_intro()], {
          lead: "colon",
          items: [m.legal_dpa_s9_3_t1(), m.legal_dpa_s9_3_t2(), m.legal_dpa_s9_3_t3(), m.legal_dpa_s9_3_t4()],
        }),
        sub(m.legal_dpa_s9_4_heading(), [m.legal_dpa_s9_4_intro()], {
          items: [
            m.legal_dpa_s9_4_item_1(), m.legal_dpa_s9_4_item_2(),
            m.legal_dpa_s9_4_item_3(), m.legal_dpa_s9_4_item_4(),
          ],
        }),
      ],
    },
    {
      heading: m.legal_dpa_s10_heading(),
      subs: [
        sub(m.legal_dpa_s10_1_heading(), [m.legal_dpa_s10_1_body()]),
        sub(m.legal_dpa_s10_2_heading(), [m.legal_dpa_s10_2_body()]),
        sub(m.legal_dpa_s10_3_heading(), [m.legal_dpa_s10_3_body()]),
      ],
    },
  ]

  return (
    <div className={cn(className)} data-dpa-version={dpa.version} data-dpa-updated={dpa.lastUpdated}>
      <div className="mb-8 max-w-prose rounded-xl bg-muted/40 p-5 text-sm text-foreground/80 print:max-w-none print:break-inside-avoid">
        <DpaFieldList
          className="space-y-1.5"
          rows={[
            [m.legal_dpa_meta_last_updated_label(), dpa.lastUpdated],
            [m.legal_dpa_meta_version_label(), dpa.version, "no"],
            [m.legal_dpa_meta_importer_label(), <DpaEntityValue key="entity" />],
            [m.legal_dpa_meta_address_label(), dpa.registeredAddress, "no"],
            [m.legal_dpa_meta_contact_label(), <DpaRichText key="m" text={dpa.securityEmail} />],
          ]}
        />
      </div>
      <nav aria-label={m.legal_dpa_jump_nav_aria()} className="mb-12 flex max-w-prose flex-wrap gap-2 print:hidden">
        {jumpLinks.map(([href, label]) => <a key={href} href={href} className={CHIP}>{label}</a>)}
      </nav>
      <div className={PROSE}>
        {sections.map((section) => (
          <section key={section.heading} id={section.id} className={section.id ? "scroll-mt-24" : undefined}>
            <h2 className="mt-10 mb-4 text-xl font-semibold">{section.heading}</h2>
            <ClauseBody paragraphs={section.paragraphs} list={section.list} footer={section.footer} />
            {section.subs?.map((item) => (
              <div key={item.heading}>
                <h3 className="mt-8 mb-3 text-lg font-medium">{item.heading}</h3>
                <ClauseBody paragraphs={item.paragraphs} list={item.list} footer={item.footer} />
              </div>
            ))}
          </section>
        ))}
        <DpaAnnexes />
      </div>
    </div>
  )
}

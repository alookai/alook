import * as m from "#paraglide/messages"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import { DATA_PROCESSING_ADDENDUM } from "@/lib/dpa"
import { DpaContent } from "@/components/dpa/dpa-content"

export const metadata = buildPublicPageMetadata({
  title: m.legal_privacy_meta_title({ title: DATA_PROCESSING_ADDENDUM.title }),
  description: m.legal_dpa_meta_description(),
  path: "/dpa",
})

export default function DpaPage() {
  return (
    <article className="mx-auto max-w-3xl px-6 pt-12 pb-28 sm:pt-24 print:max-w-none print:py-8">
      <h1 className="mb-4 text-4xl font-semibold tracking-tight sm:text-5xl">
        {DATA_PROCESSING_ADDENDUM.heading}
      </h1>
      <DpaContent />
    </article>
  )
}

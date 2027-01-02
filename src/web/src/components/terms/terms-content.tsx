import * as m from "#paraglide/messages"
import { TERMS_OF_SERVICE } from "@/lib/terms"
import { cn } from "@/lib/utils"

const linkClass =
  "underline decoration-foreground/30 underline-offset-3 transition-colors hover:decoration-foreground/60"

export function TermsContent({ className }: { className?: string }) {
  return (
    <div className={cn(className)} data-terms-version={TERMS_OF_SERVICE.version}>
      <p className="mb-12 text-sm text-muted-foreground">
        {m.legal_last_updated({ date: TERMS_OF_SERVICE.lastUpdated })}
      </p>
      <div className="prose prose-neutral max-w-[65ch] space-y-8 text-[1.0625rem] leading-relaxed dark:prose-invert">
        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">{m.legal_terms_using_heading()}</h2>
          <p className="text-foreground/80">{m.legal_terms_using_body()}</p>
        </section>
        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">{m.legal_terms_account_heading()}</h2>
          <p className="text-foreground/80">{m.legal_terms_account_body()}</p>
        </section>
        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">{m.legal_terms_content_heading()}</h2>
          <p className="text-foreground/80">{m.legal_terms_content_body_1()}</p>
          <p className="mt-4 text-foreground/80">{m.legal_terms_content_body_2()}</p>
        </section>
        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">{m.legal_terms_acceptable_heading()}</h2>
          <p className="text-foreground/80">{m.legal_terms_acceptable_intro()}</p>
          <ul className="mt-3 list-disc space-y-2 pl-6 text-foreground/80">
            <li>{m.legal_terms_acceptable_item_1()}</li>
            <li>{m.legal_terms_acceptable_item_2()}</li>
            <li>{m.legal_terms_acceptable_item_3()}</li>
            <li>{m.legal_terms_acceptable_item_4()}</li>
          </ul>
          <p className="mt-4 text-foreground/80">{m.legal_terms_acceptable_footer()}</p>
        </section>
        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">{m.legal_terms_privacy_heading()}</h2>
          <p className="text-foreground/80">
            {m.legal_terms_privacy_prefix()}
            <a href="/privacy" className={linkClass}>{m.legal_privacy_title()}</a>
            {m.legal_terms_privacy_suffix()}
          </p>
        </section>
        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">{m.legal_terms_stores_heading()}</h2>
          <p className="text-foreground/80">{m.legal_terms_stores_body()}</p>
        </section>
        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">{m.legal_terms_changes_heading()}</h2>
          <p className="text-foreground/80">
            {m.legal_terms_changes_prefix()}
            <a href="mailto:support@alook.ai" className={linkClass} translate="no">
              support@alook.ai
            </a>
            {m.common_sentence_period()}
          </p>
        </section>
      </div>
    </div>
  )
}

import * as m from "#paraglide/messages"
import { cn } from "@/lib/utils"
import { AnalyticsPreferenceControl } from "@/components/runtime/analytics-consent"

export const PRIVACY_POLICY = {
  title: m.legal_privacy_title(),
  description: m.legal_privacy_short_description(),
  lastUpdated: m.legal_privacy_last_updated(),
} as const

const linkClass =
  "underline decoration-foreground/30 underline-offset-3 transition-colors hover:decoration-foreground/60"

export function PrivacyPolicyContent({
  className,
  showAnalyticsChoices = false,
}: {
  className?: string
  showAnalyticsChoices?: boolean
}) {
  return (
    <div className={cn(className)} data-privacy-policy={PRIVACY_POLICY.lastUpdated}>
      <p className="mb-12 text-sm text-muted-foreground">
        {m.legal_last_updated({ date: PRIVACY_POLICY.lastUpdated })}
        <a href="/privacy#account-deletion" className={cn(linkClass, "mt-2 block w-fit")}>
          {m.legal_privacy_delete_heading()}
        </a>
      </p>

      <div className="prose prose-neutral max-w-[65ch] space-y-8 text-[1.0625rem] leading-relaxed dark:prose-invert">
        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">{m.legal_privacy_intro_heading()}</h2>
          <p className="text-foreground/80">
            {m.legal_privacy_intro_body_prefix()}
            <a href="https://alook.ai" className={linkClass} translate="no">alook.ai</a>
            {m.legal_privacy_intro_body_suffix()}
          </p>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">
            {m.legal_privacy_collecting_heading()}
          </h2>

          <h3 className="mt-8 mb-3 text-lg font-medium">{m.legal_privacy_types_heading()}</h3>

          <h4 className="mt-6 mb-2 text-base font-medium">
            {m.legal_privacy_personal_data_heading()}
          </h4>
          <p className="text-foreground/80">{m.legal_privacy_personal_data_intro()}</p>
          <ul className="mt-3 list-disc space-y-2 pl-6 text-foreground/80">
            <li>{m.legal_privacy_personal_item_email()}</li>
            <li>{m.legal_privacy_personal_item_name()}</li>
            <li>{m.legal_privacy_personal_item_usage()}</li>
          </ul>

          <h4 className="mt-6 mb-2 text-base font-medium">
            {m.legal_privacy_usage_data_heading()}
          </h4>
          <p className="text-foreground/80">{m.legal_privacy_usage_data_body()}</p>

          <h4 className="mt-6 mb-2 text-base font-medium">
            {m.legal_privacy_social_login_heading()}
          </h4>
          <p className="text-foreground/80">{m.legal_privacy_social_login_body()}</p>

          <h4 className="mt-6 mb-2 text-base font-medium">{m.legal_privacy_cookies_heading()}</h4>
          <p className="text-foreground/80">
            {m.legal_privacy_cookies_prefix()}
            <a href="/privacy#analytics-choices" className={linkClass}>
              {m.legal_privacy_cookies_link()}
            </a>
            {m.legal_privacy_cookies_suffix()}
          </p>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">{m.legal_privacy_use_heading()}</h2>
          <p className="text-foreground/80">{m.legal_privacy_use_intro()}</p>
          <ul className="mt-3 list-disc space-y-2 pl-6 text-foreground/80">
            <li>
              <strong>{m.legal_privacy_use_provide_lead()}</strong>
              {m.legal_privacy_use_provide_body()}
            </li>
            <li>
              <strong>{m.legal_privacy_use_account_lead()}</strong>
              {m.legal_privacy_use_account_body()}
            </li>
            <li>
              <strong>{m.legal_privacy_use_contact_lead()}</strong>
              {m.legal_privacy_use_contact_body()}
            </li>
            <li>
              <strong>{m.legal_privacy_use_requests_lead()}</strong>
              {m.legal_privacy_use_requests_body()}
            </li>
            <li>
              <strong>{m.legal_privacy_use_transfers_lead()}</strong>
              {m.legal_privacy_use_transfers_body()}
            </li>
            <li>
              <strong>{m.legal_privacy_use_other_lead()}</strong>
              {m.legal_privacy_use_other_body()}
            </li>
          </ul>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">{m.legal_privacy_sharing_heading()}</h2>
          <p className="text-foreground/80">{m.legal_privacy_sharing_intro()}</p>
          <ul className="mt-3 list-disc space-y-2 pl-6 text-foreground/80">
            <li>
              <strong>{m.legal_privacy_sharing_providers_lead()}</strong>
              {m.legal_privacy_sharing_providers_body_prefix()}
              <a href="/dpa" className={linkClass}>
                {m.legal_dpa_footer_label()}
              </a>
              {m.legal_privacy_sharing_providers_body_suffix()}
            </li>
            <li>
              <strong>{m.legal_privacy_sharing_transfers_lead()}</strong>
              {m.legal_privacy_sharing_transfers_body()}
            </li>
            <li>
              <strong>{m.legal_privacy_sharing_consent_lead()}</strong>
              {m.legal_privacy_sharing_consent_body()}
            </li>
          </ul>
          <p className="mt-4 text-foreground/80">{m.legal_privacy_sharing_no_sell()}</p>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">
            {m.legal_privacy_retention_heading()}
          </h2>
          <p className="text-foreground/80">{m.legal_privacy_retention_body_1()}</p>
          <p className="mt-4 text-foreground/80">{m.legal_privacy_retention_body_2()}</p>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">
            {m.legal_privacy_security_heading()}
          </h2>
          <p className="text-foreground/80">{m.legal_privacy_security_body()}</p>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">
            {m.legal_privacy_children_heading()}
          </h2>
          <p className="text-foreground/80">{m.legal_privacy_children_body()}</p>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">
            {m.legal_privacy_gdpr_heading()}
          </h2>
          <h3 className="mt-8 mb-3 text-lg font-medium">
            {m.legal_privacy_gdpr_bases_heading()}
          </h3>
          <p className="text-foreground/80">{m.legal_privacy_gdpr_bases_intro()}</p>
          <ul className="mt-3 list-disc space-y-2 pl-6 text-foreground/80">
            <li>
              <strong>{m.legal_privacy_gdpr_base_contract_lead()}</strong>
              {m.legal_privacy_gdpr_base_contract_body()}
            </li>
            <li>
              <strong>{m.legal_privacy_gdpr_base_interest_lead()}</strong>
              {m.legal_privacy_gdpr_base_interest_body()}
            </li>
            <li>
              <strong>{m.legal_privacy_gdpr_base_consent_lead()}</strong>
              {m.legal_privacy_gdpr_base_consent_body_prefix()}
              <a href="/privacy#analytics-choices" className={linkClass}>
                {m.legal_privacy_cookies_link()}
              </a>
              {"."}
            </li>
            <li>
              <strong>{m.legal_privacy_gdpr_base_legal_lead()}</strong>
              {m.legal_privacy_gdpr_base_legal_body()}
            </li>
          </ul>
          <h3 className="mt-8 mb-3 text-lg font-medium">
            {m.legal_privacy_gdpr_transfers_heading()}
          </h3>
          <p className="text-foreground/80">
            {m.legal_privacy_gdpr_transfers_prefix()}
            <a href="/dpa" className={linkClass}>
              {m.legal_dpa_footer_label()}
            </a>
            {"."}
          </p>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">{m.legal_privacy_rights_heading()}</h2>
          <p className="text-foreground/80">
            {m.legal_privacy_rights_body()}
            <a href="mailto:security@alook.ai" className={linkClass} translate="no">
              security@alook.ai
            </a>
            {"."}
          </p>
        </section>

        <section id="account-deletion" className="scroll-mt-24">
          <h2 className="mt-10 mb-4 text-xl font-semibold">{m.legal_privacy_delete_heading()}</h2>
          <p className="text-foreground/80">
            {m.legal_privacy_delete_intro_prefix()}
            <a href="https://alook.ai/c" className={linkClass} translate="no">alook.ai</a>
            {m.legal_privacy_delete_intro_suffix()}
          </p>
          <ol className="mt-3 list-decimal space-y-2 pl-6 text-foreground/80">
            <li>
              {m.legal_privacy_delete_step_1_prefix()}
              <strong>{m.legal_privacy_delete_step_1_user_settings()}</strong>
              {m.legal_privacy_delete_step_1_mid()}
              <strong>{m.legal_privacy_delete_step_1_my_profile()}</strong>
              {"."}
            </li>
            <li>
              {m.legal_privacy_delete_step_2_prefix()}
              <strong>{m.legal_privacy_delete_step_delete_account()}</strong>
              {m.legal_privacy_delete_step_2_mid()}
              <strong>{m.legal_privacy_delete_step_2_send_code()}</strong>
              {"."}
            </li>
            <li>
              {m.legal_privacy_delete_step_3_prefix()}
              <strong>{m.legal_privacy_delete_step_delete_account()}</strong>
              {m.legal_privacy_delete_step_3_suffix()}
            </li>
          </ol>
          <h3 className="mt-8 mb-3 text-lg font-medium">
            {m.legal_privacy_delete_data_heading()}
          </h3>
          <p className="text-foreground/80">
            {m.legal_privacy_delete_data_body_prefix()}
            <strong>{m.auth_account_deletion_requested()}</strong>
            {m.legal_privacy_delete_data_body_suffix()}
          </p>
          <h3 className="mt-8 mb-3 text-lg font-medium">
            {m.legal_privacy_delete_remain_heading()}
          </h3>
          <p className="text-foreground/80">{m.legal_privacy_delete_remain_body_1()}</p>
          <p className="mt-4 text-foreground/80">{m.legal_privacy_delete_remain_body_2()}</p>
          <h3 className="mt-8 mb-3 text-lg font-medium">
            {m.legal_privacy_delete_help_heading()}
          </h3>
          <p className="text-foreground/80">
            {m.legal_privacy_delete_help_prefix()}
            <a
              href="mailto:support@alook.ai?subject=Alook%20AI%20account%20deletion"
              className={linkClass}
              translate="no"
            >
              support@alook.ai
            </a>
            {"."}
          </p>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">
            {m.legal_privacy_changes_heading()}
          </h2>
          <p className="text-foreground/80">{m.legal_privacy_changes_body()}</p>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">
            {m.legal_privacy_contact_heading()}
          </h2>
          <p className="text-foreground/80">
            {m.legal_privacy_contact_prefix()}
            <a href="mailto:support@alook.ai" className={linkClass} translate="no">
              support@alook.ai
            </a>
            {m.legal_privacy_contact_security_mid()}
            <a href="mailto:security@alook.ai" className={linkClass} translate="no">
              security@alook.ai
            </a>
            {m.legal_privacy_contact_dpa_prefix()}
            <a href="/dpa" className={linkClass}>
              {m.legal_dpa_footer_label()}
            </a>
            {"."}
          </p>
        </section>
      </div>

      {showAnalyticsChoices ? (
        <div className="mt-12"><AnalyticsPreferenceControl /></div>
      ) : null}
    </div>
  )
}

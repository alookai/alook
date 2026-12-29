import * as m from "#paraglide/messages"

export const PRICING_FAQS = [
  {
    question: m.pricing_faq_plan_count_q(),
    answer: m.pricing_faq_plan_count_a(),
  },
  {
    question: m.pricing_faq_downgrade_q(),
    answer: m.pricing_faq_downgrade_a(),
  },
  {
    question: m.pricing_faq_model_usage_q(),
    answer: m.pricing_faq_model_usage_a(),
  },
  {
    question: m.pricing_faq_active_switch_q(),
    answer: m.pricing_faq_active_switch_a(),
  },
  {
    question: m.pricing_faq_teammates_q(),
    answer: m.pricing_faq_teammates_a(),
  },
  {
    question: m.pricing_faq_privacy_q(),
    answer: m.pricing_faq_privacy_a(),
    linkHref: "/security",
    linkLabel: m.pricing_faq_privacy_link_label(),
  },
] as const;

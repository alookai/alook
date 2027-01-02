"use client"

import type { ReactNode } from "react"
import * as m from "#paraglide/messages"
import Image from "next/image"
import { Check } from "lucide-react"
import { ZoneLink } from "@/components/layout/zone-link"
import { HandAccent } from "@/components/brand/hand-accent"
import { Button } from "@/components/ui/button"
import { PublicSiteHeader } from "@/components/home/public-site-header"
import { LandingFooter } from "@/components/home/landing-footer"
import landing from "@/components/home/landing-page.module.css"
import { PlanBots, PlanBarcode } from "@/components/pricing/plan-art"
import styles from "./pricing.module.css"
import type { PricingController } from "./pricing-client"
import { PRICING_FAQS } from "./pricing-faqs"

function machineLimitUnit(limit: number | undefined) {
  return limit === 1 ? m.pricing_limit_machine_singular() : m.pricing_limit_machine_plural()
}

function PricingPrice({ offer, free, className, inverse }: { offer?: import("@alook/shared").BillingOffer; free?: boolean; className: string; inverse?: boolean }) {
  if (free) {
    return (
      <div className={className}>
        <span className={styles.currency}>$</span>
        <span className={styles.amount}>0</span>
        <span className={styles.cadence}>{m.pricing_cadence_month()}</span>
      </div>
    )
  }
  if (!offer) {
    return (
      <div className={className} aria-label={m.pricing_price_unavailable_aria()}>
        <span className={styles.amount}>—</span>
      </div>
    )
  }
  const currency = offer.currency.toUpperCase()
  const digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2
  const parts = new Intl.NumberFormat("en", { style: "currency", currency, minimumFractionDigits: 0 }).formatToParts(offer.unitAmount / 10 ** digits)
  const symbol = parts.find((part) => part.type === "currency")?.value ?? currency
  const amount = parts.filter((part) => part.type !== "currency" && part.type !== "literal").map((part) => part.value).join("")
  const interval = offer.intervalCount === 1 ? offer.interval : `${offer.intervalCount} ${offer.interval}s`
  return <div className={className} data-inverse={inverse || undefined}><span className={styles.currency}>{symbol}</span><span className={styles.amount}>{amount}</span><span className={styles.cadence}>{`${currency} / ${interval}`}</span></div>
}

export function PricingFrame({ children }: { children: ReactNode }) {
  return (
    <div className={`landing ${landing.page} ${styles.page}`}>
      <PublicSiteHeader currentPath="/pricing" />

      <main className={styles.main}>
        <p className={styles.eyebrow}>{m.nav_pricing()}</p>
        <h1>
          {m.pricing_heading_prefix()}
          <HandAccent>{m.pricing_heading_accent()}</HandAccent>
          {m.pricing_heading_suffix()}
        </h1>
        <p className={styles.subline}>{m.pricing_subline()}</p>
        <p className={styles.contactLine}>
          <span>{m.pricing_contact_prompt()}</span>
          <ZoneLink zone="main" href="/contact" prefetch={false}>{m.pricing_contact_link()}</ZoneLink>
        </p>

        {children}
      </main>
      <LandingFooter />
    </div>
  )
}

export function PricingDetails({ controller: c }: { controller: PricingController }) {
  return <>
    <div className={styles.status} aria-live="polite">{c.message}</div>
    {c.error && (
      <div className={styles.status} role="alert">
        <span>{`${c.error} `}</span>
        <Button variant="ghost" size="sm" type="button" onClick={c.retry}>
          {m.common_action_try_again()}
        </Button>
      </div>
    )}
    <section className={styles.plans} aria-label={m.pricing_plans_aria()}>
      <article className={`${styles.plan} ${styles.freePlan} stagger-enter`}>
        <div className={styles.freeCard}>
          <Image
            className={styles.ghostMark}
            src="/alook.svg"
            alt=""
            width={280}
            height={280}
            aria-hidden="true"
          />
          <div className={styles.freeContent}>
            <h2>{m.pricing_plan_free()}</h2>
            <PricingPrice free className={styles.price} />
            <p className={styles.limit}>
              <span>{m.pricing_limit_prefix()}</span>
              <strong>{c.catalog?.free.botLimit ?? "—"}</strong>
              <span>{m.pricing_limit_agents_suffix()}</span>
            </p>
            <p className={styles.limit}>
              <span>{m.pricing_limit_prefix()}</span>
              <strong>{c.catalog?.free.machineLimit ?? "—"}</strong>
              <span>{machineLimitUnit(c.catalog?.free.machineLimit)}</span>
            </p>
            <Button size="lg" variant="secondary" className={styles.ghostButton} type="button" disabled={c.disabled("free")} aria-busy={c.busy || undefined} onClick={() => c.choose("free")} data-testid="pricing-choose-free">
              {c.label("free")}
            </Button>
          </div>
        </div>
      </article>

      <article className={`${styles.plan} ${styles.studioPlan} stagger-enter`}>
        <div className={styles.hangingTag}>
          <div className={styles.tagString} aria-hidden="true" />
          <div className={styles.tagHole} aria-hidden="true" />
          <PlanBots className={styles.ticketBots} botClassName={styles.ticketBot} avatarClassName={styles.generatedBotAvatar} />
          <div className={styles.paperTag}>
            <span className={styles.monthlyChip}>{m.pricing_studio_chip()}</span>
            <h2>{m.pricing_plan_studio()}</h2>
            <PricingPrice offer={c.offer("studio")} className={styles.price} />

            <div className={styles.tagRule} />
            <p className={styles.limit}>
              <span>{m.pricing_limit_prefix()}</span>
              <strong>{c.offer("studio")?.botLimit ?? "—"}</strong>
              <span>{m.pricing_limit_agents_suffix()}</span>
            </p>
            <p className={styles.limit}>
              <span>{m.pricing_limit_prefix()}</span>
              <strong>{c.offer("studio")?.machineLimit ?? "—"}</strong>
              <span>{machineLimitUnit(c.offer("studio")?.machineLimit)}</span>
            </p>
            <Button size="lg" variant="default" className={styles.studioButton} type="button" disabled={c.disabled("studio")} aria-busy={c.busy || undefined} onClick={() => c.choose("studio")} data-testid="pricing-choose-studio">
            {c.label("studio")}
            </Button>
            <div className={styles.tagFooter}>
              <span>{m.pricing_studio_badge()}</span>
              <PlanBarcode className={styles.barcode} />
            </div>
          </div>
        </div>
      </article>

      <article className={`${styles.plan} ${styles.housePlan} stagger-enter`}>
        <div className={styles.ticketMain}>
          <div className={styles.ticketTopline}>
            <h2>{m.pricing_plan_house()}</h2>
            <span>{m.pricing_house_badge()}</span>
          </div>
          <PricingPrice offer={c.offer("house")} className={styles.price} inverse />

          <p className={styles.houseLimit}>
            <span>{m.pricing_limit_prefix()}</span>
            <strong>{c.offer("house")?.botLimit ?? "—"}</strong>
            <span>{m.pricing_limit_agents_suffix()}</span>
          </p>
          <p className={styles.houseLimit}>
            <span>{m.pricing_limit_prefix()}</span>
            <strong>{c.offer("house")?.machineLimit ?? "—"}</strong>
            <span>{machineLimitUnit(c.offer("house")?.machineLimit)}</span>
          </p>
          <Button size="lg" variant="secondary" className={styles.houseButton} type="button" disabled={c.disabled("house")} aria-busy={c.busy || undefined} onClick={() => c.choose("house")} data-testid="pricing-choose-house">
            {c.label("house")}
          </Button>
          <span className={styles.ticketSerial}>{m.pricing_house_serial()}</span>
        </div>

        <div className={styles.ticketStubWrap} aria-hidden="true">
          <div className={styles.ticketStub}>
            <span className={styles.perforation} />
            <div className={styles.theater}>
              <div className={styles.theaterScreen} />
              <div className={styles.seatGrid}>
                {Array.from({ length: Math.ceil((c.offer("house")?.botLimit ?? 0) / 8) }, (_, rowIndex) => (
                  <div className={styles.seatRow} key={rowIndex}>
                    {Array.from({ length: Math.min(8, (c.offer("house")?.botLimit ?? 0) - rowIndex * 8) }, (_, seatIndex) => (
                      <span className={styles.seat} key={seatIndex} />
                    ))}
                  </div>
                ))}
              </div>
            </div>
            <PlanBarcode className={styles.barcode} />
          </div>
        </div>
      </article>
    </section>

    <section className={styles.includedSection} aria-labelledby="pricing-included-title">
      <h2 id="pricing-included-title" className={styles.includedHeading}>
        {m.pricing_included_heading_prefix()}
        <HandAccent>{m.pricing_included_heading_accent()}</HandAccent>
      </h2>
      <p className={styles.includedSubline}>{m.pricing_included_subline()}</p>
      <ul className={styles.includedGrid}>
        <li className={`${styles.includedItem} stagger-enter`}>
          <Check size={16} className={styles.includedIcon} aria-hidden="true" />
          <strong>{m.pricing_included_unlimited()}</strong>
        </li>
        <li className={`${styles.includedItem} stagger-enter`}>
          <Check size={16} className={styles.includedIcon} aria-hidden="true" />
          <strong>{m.pricing_included_any_bot()}</strong>
        </li>
        <li className={`${styles.includedItem} stagger-enter`}>
          <Check size={16} className={styles.includedIcon} aria-hidden="true" />
          <strong>{m.pricing_included_remote_agents()}</strong>
        </li>
        <li className={`${styles.includedItem} stagger-enter`}>
          <Check size={16} className={styles.includedIcon} aria-hidden="true" />
          <strong>{m.pricing_included_other_apps()}</strong>
        </li>
      </ul>
    </section>

    <section className={styles.faq} aria-labelledby="pricing-faq-title">
      <h2 id="pricing-faq-title">
        {m.common_faq_heading_prefix()}
        <HandAccent>{m.common_faq_heading_accent()}</HandAccent>
      </h2>
      <dl className={styles.faqGrid}>
        {PRICING_FAQS.map((item) => {
          const period = m.common_sentence_period()
          const suffix = "linkHref" in item ? `${m.pricing_faq_link_read_prefix()}${item.linkLabel}${period}` : null
          const body = suffix && item.answer.endsWith(suffix)
            ? item.answer.slice(0, -suffix.length)
            : item.answer
          return (
            <div key={item.question} className={styles.faqItem}>
              <dt>{item.question}</dt>
              <dd>
                <span>{body}</span>
                {"linkHref" in item ? (
                  <span>
                    <span>{m.pricing_faq_link_read_prefix()}</span>
                    <ZoneLink zone="main" href={item.linkHref} prefetch={false} className={styles.includedLink}>
                      {item.linkLabel}
                    </ZoneLink>
                    <span>{period}</span>
                  </span>
                ) : null}
              </dd>
            </div>
          )
        })}
      </dl>
    </section>
  </>
}

"use client"

import type { ReactNode } from "react"
import Image from "next/image"
import Link from "next/link"
import { Check } from "lucide-react"
import { HandAccent } from "@/components/brand/hand-accent"
import { Button } from "@/components/ui/button"
import { PublicSiteHeader } from "@/components/home/public-site-header"
import { LandingFooter } from "@/components/home/landing-footer"
import landing from "@/components/home/landing-page.module.css"
import { PlanBots, PlanBarcode } from "@/components/pricing/plan-art"
import styles from "./pricing.module.css"
import type { PricingController } from "./pricing-client"
import { PRICING_FAQS } from "./pricing-faqs"

function PricingPrice({ offer, free, className, inverse }: { offer?: import("@alook/shared").BillingOffer; free?: boolean; className: string; inverse?: boolean }) {
  if (free) return <div className={className}><span className={styles.currency}>$</span><span className={styles.amount}>0</span><span className={styles.cadence}> / month</span></div>
  if (!offer) return <div className={className} aria-label="Price unavailable"><span className={styles.amount}>—</span></div>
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
        <p className={styles.eyebrow}>Pricing</p>
        <h1>Choose the right <HandAccent>space</HandAccent> for your AI agents</h1>
        <p className={styles.subline}>People and rooms are always free. Pay only for more AI agents or machines — zero token markup.</p>
        <p className={styles.contactLine}><span>Questions about a plan? </span><Link href="/contact" prefetch={false}>Contact us</Link></p>

        {children}
      </main>
      <LandingFooter />
    </div>
  )
}

export function PricingDetails({ controller: c }: { controller: PricingController }) {
  return <>
    <div className={styles.status} aria-live="polite">{c.message}</div>
    {c.error && <div className={styles.status} role="alert"><span>{`${c.error} `}</span><Button variant="ghost" size="sm" type="button" onClick={c.retry}>Try again</Button></div>}
    <section className={styles.plans} aria-label="Alook plans">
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
            <h2>Free</h2>
            <PricingPrice free className={styles.price} />
            <p className={styles.limit}>
              <span>Up to </span><strong>{c.catalog?.free.botLimit ?? "—"}</strong><span> AI agents</span>
            </p>
            <p className={styles.limit}><span>Up to </span><strong>{c.catalog?.free.machineLimit ?? "—"}</strong><span>{c.catalog?.free.machineLimit === 1 ? " machine" : " machines"}</span></p>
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
            <span className={styles.monthlyChip}>Monthly</span>
            <h2>Studio</h2>
            <PricingPrice offer={c.offer("studio")} className={styles.price} />

            <div className={styles.tagRule} />
            <p className={styles.limit}>
              <span>Up to </span><strong>{c.offer("studio")?.botLimit ?? "—"}</strong><span> AI agents</span>
            </p>
            <p className={styles.limit}><span>Up to </span><strong>{c.offer("studio")?.machineLimit ?? "—"}</strong><span>{c.offer("studio")?.machineLimit === 1 ? " machine" : " machines"}</span></p>
            <Button size="lg" variant="default" className={styles.studioButton} type="button" disabled={c.disabled("studio")} aria-busy={c.busy || undefined} onClick={() => c.choose("studio")} data-testid="pricing-choose-studio">
            {c.label("studio")}
            </Button>
            <div className={styles.tagFooter}>
              <span>Studio · 010</span>
              <PlanBarcode className={styles.barcode} />
            </div>
          </div>
        </div>
      </article>

      <article className={`${styles.plan} ${styles.housePlan} stagger-enter`}>
        <div className={styles.ticketMain}>
          <div className={styles.ticketTopline}>
            <h2>House</h2>
            <span>House · 040</span>
          </div>
          <PricingPrice offer={c.offer("house")} className={styles.price} inverse />

          <p className={styles.houseLimit}>
            <span>Up to </span><strong>{c.offer("house")?.botLimit ?? "—"}</strong><span> AI agents</span>
          </p>
          <p className={styles.houseLimit}><span>Up to </span><strong>{c.offer("house")?.machineLimit ?? "—"}</strong><span>{c.offer("house")?.machineLimit === 1 ? " machine" : " machines"}</span></p>
          <Button size="lg" variant="secondary" className={styles.houseButton} type="button" disabled={c.disabled("house")} aria-busy={c.busy || undefined} onClick={() => c.choose("house")} data-testid="pricing-choose-house">
            {c.label("house")}
          </Button>
          <span className={styles.ticketSerial}>Monthly access</span>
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
      <h2 id="pricing-included-title" className={styles.includedHeading}>Included on <HandAccent>every plan</HandAccent></h2>
      <p className={styles.includedSubline}>Zero per-seat fees. Zero token markup.</p>
      <ul className={styles.includedGrid}>
        <li className={`${styles.includedItem} stagger-enter`}>
          <Check size={16} className={styles.includedIcon} aria-hidden="true" />
          <strong>Unlimited servers &amp; members</strong>
        </li>
        <li className={`${styles.includedItem} stagger-enter`}>
          <Check size={16} className={styles.includedIcon} aria-hidden="true" />
          <strong>Any human ↔ any bot</strong>
        </li>
        <li className={`${styles.includedItem} stagger-enter`}>
          <Check size={16} className={styles.includedIcon} aria-hidden="true" />
          <strong>Remote local agents</strong>
        </li>
        <li className={`${styles.includedItem} stagger-enter`}>
          <Check size={16} className={styles.includedIcon} aria-hidden="true" />
          <strong>Reach agents in other apps, alerts &amp; schedules</strong>
        </li>
      </ul>
    </section>

    <section className={styles.faq} aria-labelledby="pricing-faq-title">
      <h2 id="pricing-faq-title">Questions, <HandAccent>answered</HandAccent></h2>
      <dl className={styles.faqGrid}>
        {PRICING_FAQS.map((item) => {
          const suffix = "linkHref" in item ? ` Read ${item.linkLabel}.` : null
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
                    <span>{" Read "}</span>
                    <Link href={item.linkHref} prefetch={false} className={styles.includedLink}>
                      {item.linkLabel}
                    </Link>
                    <span>.</span>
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

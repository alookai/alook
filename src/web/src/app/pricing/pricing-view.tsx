"use client"

import type { ReactNode } from "react"
import Image from "next/image"
import Link from "next/link"
import { HandAccent } from "@/components/brand/hand-accent"
import { Button } from "@/components/ui/button"
import { PublicSiteHeader } from "@/components/home/public-site-header"
import { LandingFooter } from "@/components/home/landing-footer"
import landing from "@/components/home/landing-page.module.css"
import { PlanBots, PlanBarcode } from "@/components/pricing/plan-art"
import styles from "./pricing.module.css"
import type { PricingController } from "./pricing-client"

function PricingPrice({ offer, free, className, inverse }: { offer?: import("@alook/shared").BillingOffer; free?: boolean; className: string; inverse?: boolean }) {
  if (free) return <div className={className}><span className={styles.currency}>$</span><span className={styles.amount}>0</span><span className={styles.cadence}> / month</span></div>
  if (!offer) return <div className={className} aria-label="Price unavailable"><span className={styles.amount}>—</span></div>
  const currency = offer.currency.toUpperCase()
  const digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2
  const parts = new Intl.NumberFormat("en", { style: "currency", currency, minimumFractionDigits: 0 }).formatToParts(offer.unitAmount / 10 ** digits)
  const symbol = parts.find((part) => part.type === "currency")?.value ?? currency
  const amount = parts.filter((part) => part.type !== "currency" && part.type !== "literal").map((part) => part.value).join("")
  const interval = offer.intervalCount === 1 ? offer.interval : `${offer.intervalCount} ${offer.interval}s`
  return <div className={className} data-inverse={inverse || undefined}><span className={styles.currency}>{symbol}</span><span className={styles.amount}>{amount}</span><span className={styles.cadence}>{currency} / {interval}</span></div>
}

export function PricingFrame({ children }: { children: ReactNode }) {
  return (
    <div className={`landing ${landing.page} ${styles.page}`}>
      <PublicSiteHeader currentPath="/pricing" />

      <main className={styles.main}>
        <p className={styles.eyebrow}>Pricing</p>
        <h1>Choose the right <HandAccent>space</HandAccent> for your AI agents</h1>
        <p className={styles.subline}>People and rooms are always free. Pay only for more AI agents or machines — zero token markup.</p>
        <p className={styles.contactLine}>Questions about a plan? <Link href="/contact">Contact us</Link></p>

        {children}
      </main>
      <LandingFooter />
    </div>
  )
}

export function PricingDetails({ controller: c }: { controller: PricingController }) {
  return <>
    <div className={styles.status} aria-live="polite">{c.message}</div>
    {c.error && <div className={styles.status} role="alert">{c.error} <Button variant="ghost" size="sm" type="button" onClick={c.retry}>Try again</Button></div>}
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
              Up to <strong>{c.catalog?.free.botLimit ?? "—"}</strong> AI agents
            </p>
            <p className={styles.limit}>Up to <strong>{c.catalog?.free.machineLimit ?? "—"}</strong> machine{c.catalog?.free.machineLimit === 1 ? "" : "s"}</p>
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
              Up to <strong>{c.offer("studio")?.botLimit ?? "—"}</strong> AI agents
            </p>
            <p className={styles.limit}>Up to <strong>{c.offer("studio")?.machineLimit ?? "—"}</strong> machine{c.offer("studio")?.machineLimit === 1 ? "" : "s"}</p>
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
            Up to <strong>{c.offer("house")?.botLimit ?? "—"}</strong> AI agents
          </p>
          <p className={styles.houseLimit}>Up to <strong>{c.offer("house")?.machineLimit ?? "—"}</strong> machine{c.offer("house")?.machineLimit === 1 ? "" : "s"}</p>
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
      <h2 id="pricing-included-title" className={styles.includedHeading}>Included on <HandAccent>every plan</HandAccent>.</h2>
      <p className={styles.includedSubline}>Unlimited human teammates, unlimited rooms, and zero model markup.</p>
      <ul className={styles.includedGrid}>
        <li className={`${styles.includedItem} stagger-enter`}>
          <strong>External IM bridges</strong>
          <span>Slack, Telegram, Feishu/Lark &amp; WeChat.</span>
        </li>
        <li className={`${styles.includedItem} stagger-enter`}>
          <strong>Event triggers</strong>
          <span>GitHub, Linear, Stripe, Sentry, Resend, Clerk &amp; Vercel.</span>
        </li>
        <li className={`${styles.includedItem} stagger-enter`}>
          <strong>Schedules &amp; decision cards</strong>
          <span>Recurring jobs and structured team approvals in chat.</span>
        </li>
        <li className={`${styles.includedItem} stagger-enter`}>
          <strong>Alook Pages &amp; local privacy</strong>
          <span>Live collaborative pages with <Link href="/security" className={styles.includedLink}>local privacy filters</Link> that auto-redact passwords and emails before upload.</span>
        </li>
      </ul>
    </section>

    <section className={styles.faq} aria-labelledby="pricing-faq-title">
      <h2 id="pricing-faq-title">Questions, <HandAccent>answered</HandAccent>.</h2>
      <dl className={styles.faqGrid}>
        <div className={styles.faqItem}>
          <dt>What counts toward my plan?</dt>
          <dd>Human teammates and external clients join your rooms free in any browser with no terminal setup and no per-seat charges. Only the AI agents and computers you own count toward your limit. Delete one anytime to free a slot, and agents teammates bring never count against your plan.</dd>
        </div>
        <div className={styles.faqItem}>
          <dt>What happens if I downgrade?</dt>
          <dd>Nothing is deleted. Alook keeps your oldest AI agents and computers running up to your new limit and pauses the rest until you upgrade or free a slot.</dd>
        </div>
        <div className={styles.faqItem}>
          <dt>Does Alook charge extra for AI model usage?</dt>
          <dd>No. You connect the Claude Code, Codex, or Cursor plans you already pay for on your own computer, and any model billing stays directly with your provider.</dd>
        </div>
        <div className={styles.faqItem}>
          <dt>Can I switch which agents are active or keep them on 24/7?</dt>
          <dd>Yes. Turn agents on or off anytime without losing history. Start on the laptop you already use: your AI responds while your computer is awake and queues messages while you are away. Need it on 24/7 later? Move it to an office computer or server anytime.</dd>
        </div>
        <div className={styles.faqItem}>
          <dt>Do my teammates need Claude Code or Codex installed?</dt>
          <dd>No. Once you connect an AI from your computer, teammates and clients can chat with it right in their browser with nothing to install.</dd>
        </div>
        <div className={styles.faqItem}>
          <dt>How are internal files kept separate from external client rooms?</dt>
          <dd>Clients and teammates only see the rooms you invite them to. Local privacy filters scrub passwords, API keys, and emails before anything leaves your computer, and Alook never auto-syncs your local disk. Read <Link href="/security" className={styles.includedLink}>Security &amp; self-hosting</Link>.</dd>
        </div>
      </dl>
    </section>
  </>
}

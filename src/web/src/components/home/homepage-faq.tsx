"use client"

import { lazy, Suspense, useState, type ReactNode } from "react"
import styles from "./landing-page.module.css"
import { HandAccent } from "@/components/brand/hand-accent"
import { Card } from "@/components/ui/card"
import { FAQ_PAGE_SCHEMA, HOME_FAQS } from "./landing-content"

const FaqConnectMachineReplay = lazy(() => import("./faq-connect-machine-replay"))
const CONNECT_REPLAY_QUESTION = "How do I get started with Alook?"

export type LandingFaqItem = {
  question: string
  answer: string
  link?: { label: string; href: string }
}

const FAQ_PAGE_SCHEMA_JSON = JSON.stringify(FAQ_PAGE_SCHEMA).replace(/</g, "\\u003c")

function FaqSectionFrame({
  schemaJson,
  kicker,
  heading,
  description,
  children,
}: {
  schemaJson: string
  kicker: string
  heading: ReactNode
  description: string
  children: ReactNode
}) {
  return (
    <section
      id="faq"
      className={styles.faqSection}
      aria-labelledby="homepage-faq-heading"
      data-testid="landing-faq"
    >
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: schemaJson }}
      />
      <div className={styles.faqLayout} data-landing-scroll-anchor>
        <div className={styles.faqIntro}>
          <p className={`${styles.sectionMuted} ${styles.faqKicker}`}>{kicker}</p>
          <h2 id="homepage-faq-heading">{heading}</h2>
          <p>{description}</p>
        </div>
        {children}
      </div>
    </section>
  )
}

function FaqAnswerParagraphs({ answer, link }: Pick<LandingFaqItem, "answer" | "link">) {
  const paragraphs = answer.split("\n\n")
  const hasInlineLink = Boolean(link && paragraphs.some((paragraph) => paragraph.includes(link.label)))
  return (
    <div className={styles.faqAnswer}>
      {paragraphs.map((paragraph) => (
        <p key={paragraph}>
          {link && paragraph.includes(link.label) ? (
            <>
              {paragraph.split(link.label)[0]}
              <a href={link.href}>{link.label}</a>
              {paragraph.split(link.label)[1]}
            </>
          ) : paragraph}
        </p>
      ))}
      {link && !hasInlineLink ? (
        <p>
          <a href={link.href}>{link.label}</a>
        </p>
      ) : null}
    </div>
  )
}

export function HomepageFaq() {
  return (
    <FaqSectionFrame
      schemaJson={FAQ_PAGE_SCHEMA_JSON}
      kicker="Alook, in plain terms"
      heading={<>Questions, <HandAccent>answered</HandAccent></>}
      description="What runs where, who stays in control, and how Alook fits beside the tools you already use."
    >
      <HomepageFaqList />
    </FaqSectionFrame>
  )
}

const OPEN_HOME_FAQ_INDICES = new Set([0, 6, 7])

export function HomepageFaqList() {
  const [connectReplayMounted, setConnectReplayMounted] = useState(false)
  const [connectReplayOpen, setConnectReplayOpen] = useState(false)

  return (
        <Card className={styles.faqList}>
          {HOME_FAQS.map(({ question, answer, link }, index) => {
            const hasConnectReplay = question === CONNECT_REPLAY_QUESTION
            return (
              <details
                key={question}
                className={styles.faqItem}
                open={hasConnectReplay ? connectReplayOpen : OPEN_HOME_FAQ_INDICES.has(index)}
                onToggle={hasConnectReplay ? (event) => {
                  const isOpen = event.currentTarget.open
                  setConnectReplayOpen(isOpen)
                  if (isOpen) setConnectReplayMounted(true)
                } : undefined}
              >
                <summary>
                  <span>{question}</span>
                  <span className={styles.faqMarker} aria-hidden="true" />
                </summary>
                <FaqAnswerParagraphs answer={answer} link={link} />
                {hasConnectReplay && connectReplayMounted ? (
                  <Suspense
                    fallback={
                      <div
                        className="mb-8 aspect-1120/660 w-full rounded-lg border border-border bg-background/60"
                        role="status"
                        aria-label="Loading Connect a machine replay"
                      />
                    }
                  >
                    <FaqConnectMachineReplay active={connectReplayOpen} />
                  </Suspense>
                ) : null}
              </details>
            )
          })}
        </Card>
  )
}

export function LandingFaqSection({
  faqs,
  kicker,
  heading,
  description,
}: {
  faqs: readonly LandingFaqItem[]
  kicker: string
  heading: ReactNode
  description: string
}) {
  const schemaJson = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: faqs.map(({ question, answer }) => ({
      "@type": "Question",
      name: question,
      acceptedAnswer: {
        "@type": "Answer",
        text: answer,
      },
    })),
  }).replace(/</g, "\\u003c")

  return (
    <FaqSectionFrame
      schemaJson={schemaJson}
      kicker={kicker}
      heading={heading}
      description={description}
    >
      <Card className={styles.faqList}>
        {faqs.map(({ question, answer, link }, index) => (
          <details key={question} className={styles.faqItem} open={index < 2}>
            <summary>
              <span>{question}</span>
              <span className={styles.faqMarker} aria-hidden="true" />
            </summary>
            <FaqAnswerParagraphs answer={answer} link={link} />
          </details>
        ))}
      </Card>
    </FaqSectionFrame>
  )
}

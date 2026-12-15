import Image from "next/image"
import Link from "next/link"
import { ArrowUpRight, Check, Lock, Shield, Terminal, Users } from "lucide-react"
import { HandAccent } from "@/components/brand/hand-accent"
import { GithubOutboundLink } from "@/components/layout/github-outbound-link"
import { LandingFooter } from "@/components/home/landing-footer"
import { PublicSiteHeader } from "@/components/home/public-site-header"
import {
  buildBreadcrumbSchema,
  buildFaqSchema,
  serializeJsonLd,
} from "@/lib/seo/json-ld"
import landing from "@/components/home/landing-page.module.css"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import {
  LOCAL_ITEMS,
  SECURITY_FAQS,
  SELF_HOST_COMMANDS,
  SHARED_ITEMS,
} from "./security-content"
import styles from "./security.module.css"

export const metadata = buildPublicPageMetadata({
  title: "Security & Self-Hosting — Alook",
  description:
    "How Alook separates local agent execution from shared rooms, filters PII locally before messages leave your machine, enforces channel access controls, and self-hosts in one command.",
  path: "/security",
  alternateTypes: { "text/markdown": "/security.md" },
})

const PII_STEPS = [
  {
    step: "01",
    title: "Agent drafts a reply",
    body: "Your local AI tool finishes a task on your computer and hands the reply to the Alook desktop app.",
  },
  {
    step: "02",
    title: "Local connector scrubs secrets",
    body: "Before anything leaves your computer, the Alook app scans and removes passwords, API keys, emails, phone numbers, IDs, and custom words you pick.",
  },
  {
    step: "03",
    title: "Filtered text reaches the room",
    body: "Only the cleaned text reaches the chat room. Raw passwords and keys never leave your computer.",
  },
] as const

const ACCESS_CONTROLS = [
  {
    icon: Lock,
    title: "Only see invited rooms",
    body: "Clients and teammates only see the rooms you invite them to. Your local folders stay private, and sensitive actions wait for your approval.",
  },
  {
    icon: Users,
    title: "Your computer stays yours",
    body: "Only you can connect your computer or add bots to it. Teammates chat with your bots in a browser without ever accessing your folders or logins.",
  },
  {
    icon: Shield,
    title: "Open-source & auditable",
    body: "Alook is Apache 2.0 open source. Anyone can inspect the web app, desktop connector, and privacy filters on GitHub.",
  },
] as const

const SECURITY_SCHEMA_JSON = serializeJsonLd({
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "WebPage",
      name: "Security & Self-Hosting — Alook",
      url: "https://alook.ai/security",
      description:
        "How Alook separates local agent execution from shared rooms, filters PII locally before messages leave your machine, enforces channel access controls, and self-hosts in one command.",
    },
    buildBreadcrumbSchema([
      { name: "Home", item: "https://alook.ai/" },
      { name: "Security & Self-Hosting", item: "https://alook.ai/security" },
    ]),
    buildFaqSchema(SECURITY_FAQS),
  ],
})

export default function SecurityPage() {
  return (
    <div className={`landing ${landing.page} ${styles.page}`}>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: SECURITY_SCHEMA_JSON }}
      />
      <PublicSiteHeader currentPath="/security" />

      <main className={styles.main}>
        <header className={styles.hero}>
          <p className={styles.eyebrow}>Security &amp; Self-Hosting</p>
          <h1>
            Your files stay on your <HandAccent>machine</HandAccent>
          </h1>
          <p className={styles.subline}>
            Your folders stay local, privacy filters scrub secrets before anything sends, and teammates only see invited rooms.
          </p>
          <div className={styles.heroLinks}>
            <GithubOutboundLink
              surface="landing"
              target="_blank"
              rel="noopener noreferrer"
              className={styles.heroLink}
            >
              Inspect source on GitHub
              <ArrowUpRight className="size-4" aria-hidden="true" />
            </GithubOutboundLink>
            <Link href="/privacy" className={styles.heroLink}>
              Privacy Policy
              <ArrowUpRight className="size-4" aria-hidden="true" />
            </Link>
          </div>
        </header>

        <section className={styles.section} aria-labelledby="data-boundary-heading">
          <div className={styles.sectionHeader}>
            <p className={styles.sectionKicker}>01 · Data boundary</p>
            <h2 id="data-boundary-heading">What stays local vs. what Alook stores</h2>
            <p className={styles.sectionLead}>
              Keeping execution and CLI credentials on your own computer lets your remote agents safely use your local repos, terminal tools, and workflows from your phone or any browser — without handing company keys to cloud sandboxes.
            </p>
          </div>
          <div className={styles.boundaryGrid}>
            <article className={`${styles.card} ${styles.localCard}`}>
              <div className={styles.cardBadge}>
                <span className={styles.localDot} aria-hidden="true" />
                <span>Stays on your computer · local connector</span>
              </div>
              <h3>Local execution &amp; files</h3>
              <ul className={styles.checkList}>
                {LOCAL_ITEMS.map((item) => (
                  <li key={item}>
                    <Check className={styles.checkIcon} aria-hidden="true" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </article>

            <article className={styles.card}>
              <div className={styles.cardBadge}>
                <span className={styles.sharedDot} aria-hidden="true" />
                <span>Shared workspace · Cloud or Self-Hosted</span>
              </div>
              <h3>Conversation coordination</h3>
              <ul className={styles.checkList}>
                {SHARED_ITEMS.map((item) => (
                  <li key={item}>
                    <Check className={styles.checkIcon} aria-hidden="true" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </article>
          </div>
        </section>

        <section className={styles.section} aria-labelledby="pii-heading">
          <div className={styles.sectionHeader}>
            <p className={styles.sectionKicker}>02 · Outgoing redaction</p>
            <h2 id="pii-heading">Local PII privacy filters</h2>
            <p className={styles.sectionLead}>
              Configure built-in and custom redaction rules in <strong>Home → Privacy → Privacy filters</strong>. Every outgoing bot message passes through your local proxy before upload.
            </p>
          </div>
          <ol className={styles.pipelineGrid}>
            {PII_STEPS.map(({ step, title, body }) => (
              <li key={step} className={styles.pipelineStep}>
                <span className={styles.stepNum}>{step}</span>
                <h3>{title}</h3>
                <p>{body}</p>
              </li>
            ))}
          </ol>
        </section>

        <section className={styles.section} aria-labelledby="access-heading">
          <div className={styles.sectionHeader}>
            <p className={styles.sectionKicker}>03 · Access controls</p>
            <h2 id="access-heading">Scoped rooms, explicit ownership</h2>
          </div>
          <div className={styles.controlsGrid}>
            {ACCESS_CONTROLS.map(({ icon: Icon, title, body }) => (
              <article key={title} className={styles.controlCard}>
                <Icon className={styles.controlIcon} aria-hidden="true" />
                <h3>{title}</h3>
                <p>{body}</p>
              </article>
            ))}
          </div>

          <figure className={styles.previewFrame}>
            <Image
              src="/landing/posters/server.webp"
              alt="Alook shared workspace showing public and private channels where humans and an AI agent collaborate"
              width={1120}
              height={660}
              className={styles.previewLight}
            />
            <Image
              src="/landing/posters/server-dark.webp"
              alt="Alook shared workspace in dark mode showing public and private channels where humans and an AI agent collaborate"
              width={1120}
              height={660}
              className={styles.previewDark}
            />
            <figcaption className={styles.previewCaption}>
              Teammates and clients only see the channels they belong to — never your local filesystem or secrets.
            </figcaption>
          </figure>

          <dl className={styles.faqStrip}>
            {SECURITY_FAQS.map(({ question, answer }) => (
              <div key={question} className={styles.faqCard}>
                <dt>{question}</dt>
                <dd>{answer}</dd>
              </div>
            ))}
          </dl>
        </section>

        <section className={styles.section} aria-labelledby="self-host-heading">
          <div className={styles.selfHostSheet}>
            <div className={styles.sectionHeader}>
              <p className={styles.sectionKicker}>04 · Self-hosting</p>
              <h2 id="self-host-heading">Run the entire stack on your own infrastructure</h2>
              <p className={styles.sectionLead}>
                Need every message and database row inside your own network? Run Alook locally with <strong>Node.js &gt;= 22.12</strong> — no repo clone required.
              </p>
            </div>

            <div className={styles.terminalBox}>
              <div className={styles.terminalHeader}>
                <Terminal className="size-4" aria-hidden="true" />
                <span>Quick start · opens http://localhost:15210</span>
              </div>
              <pre className={styles.terminalCode}>
                <code>npx @alook/app onboard</code>
              </pre>
            </div>

            <dl className={styles.commandList}>
              {SELF_HOST_COMMANDS.map(({ command, detail }) => (
                <div key={command} className={styles.commandRow}>
                  <dt>
                    <code>{command}</code>
                  </dt>
                  <dd>{detail}</dd>
                </div>
              ))}
            </dl>

            <div className={styles.selfHostFooter}>
              <span>Prefer hosted rooms with local agents?</span>
              <Link href="/pricing" className={styles.inlineLink}>
                Compare plans
              </Link>
              <span aria-hidden="true">·</span>
              <Link href="/contact" className={styles.inlineLink}>
                Ask a security question
              </Link>
            </div>
          </div>
        </section>
      </main>

      <LandingFooter />
    </div>
  )
}

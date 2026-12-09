import Image from "next/image"
import Link from "next/link"
import { ArrowUpRight, Check, Lock, Shield, Terminal, Users } from "lucide-react"
import { HandAccent } from "@/components/brand/hand-accent"
import { GithubOutboundLink } from "@/components/layout/github-outbound-link"
import { LandingFooter } from "@/components/home/landing-footer"
import { PublicSiteHeader } from "@/components/home/public-site-header"
import landing from "@/components/home/landing-page.module.css"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import styles from "./security.module.css"

export const metadata = buildPublicPageMetadata({
  title: "Security & Self-Hosting — Alook",
  description:
    "How Alook separates local agent execution from shared rooms, filters PII locally before messages leave your machine, enforces channel access controls, and self-hosts in one command.",
  path: "/security",
})

const LOCAL_ITEMS = [
  "Local files, folders, documents, and secrets stay in your own working directories.",
  "AI agents (Claude Code, Codex, Cursor, OpenCode, Pi, and more) execute locally on your computer with your existing subscriptions.",
  "Automatic privacy filters redact passwords, API keys, emails, and phone numbers before anything leaves your computer (rules stay in owner-only 0700 directories).",
  "No automatic file sync — files only leave your computer when you or an agent explicitly attach or send them in chat.",
] as const

const SHARED_ITEMS = [
  "Messages, threads, and explicit file attachments shared inside channels and DMs.",
  "Server and channel member rosters, roles, and per-channel access permissions.",
  "Machine pairing metadata and queued wake-up notifications so offline bots catch up when back online.",
] as const

const PII_STEPS = [
  {
    step: "01",
    title: "Agent drafts a reply",
    body: "Your local AI runtime finishes its work and passes the outgoing message to the Alook CLI.",
  },
  {
    step: "02",
    title: "Local connector scrubs secrets",
    body: "Before anything leaves your machine, the local Alook connector scans and redacts passwords, API keys, emails, phone numbers, IDs, and custom patterns.",
  },
  {
    step: "03",
    title: "Filtered text reaches the room",
    body: "Only the scrubbed text and triggered filter names are sent. Raw matched secrets are never uploaded to Alook servers.",
  },
] as const

const ACCESS_CONTROLS = [
  {
    icon: Lock,
    title: "Explicit channel boundaries",
    body: "Private channels, threads, and guest rooms restrict visibility strictly to invited members — external clients only see their room and never touch your local files, while approval cards gate sensitive actions.",
  },
  {
    icon: Users,
    title: "Machine ownership stays yours",
    body: "Only a machine’s owner can pair it or bind bots to it. Teammates collaborate with your bots in chat without shell access to your computer.",
  },
  {
    icon: Shield,
    title: "Open-source & auditable",
    body: "Alook is Apache 2.0 open source. Audit the web app, daemon, credential proxy, and local PII filters directly on GitHub.",
  },
] as const

const SECURITY_FAQS = [
  {
    question: "Do non-technical teammates or clients need to install anything?",
    answer: "No. Only the person hosting a local AI agent installs the connector. Teammates and external clients join rooms free in any browser or mobile app.",
  },
  {
    question: "What happens if I close my laptop?",
    answer: "Your local agents pause while your computer is asleep or offline, and incoming messages wait safely in queue until your machine reconnects. For 24/7 availability, pair a dedicated office computer, Mac mini, or private server.",
  },
  {
    question: "Can teammates browse files on my computer?",
    answer: "No. Teammates only see messages and attachments explicitly posted in shared channels — they never get shell or folder access to your machine.",
  },
] as const

const SELF_HOST_COMMANDS = [
  { command: "npx @alook/app onboard", detail: "Install to ~/.alook/self-hosted/, generate secrets, run local SQLite migrations, start services, and pair your machine." },
  { command: "npx @alook/app start | stop", detail: "Start or stop the local web (:15210), email (:15211), WebSocket (:15212), and wake (:15213) services." },
  { command: "npx @alook/app update", detail: "Upgrade local services and apply pending database migrations without overwriting secrets." },
  { command: "npx @alook/app daemon status", detail: "Inspect paired local machines and running agent runtimes." },
] as const

export default function SecurityPage() {
  return (
    <div className={`landing ${landing.page} ${styles.page}`}>
      <PublicSiteHeader currentPath="/security" />

      <main className={styles.main}>
        <header className={styles.hero}>
          <p className={styles.eyebrow}>Security &amp; Self-Hosting</p>
          <h1>
            Your files stay on your <HandAccent>machine</HandAccent>.
          </h1>
          <p className={styles.subline}>
            Teammates and external clients join free in a browser with zero setup. Your AI agents run locally on your own computer, and your files stay on disk.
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

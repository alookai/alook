import type { ComparisonPage } from "./compare"

export const COMPARE_PROACTIVE_PAGES: readonly ComparisonPage[] = [
  {
    slug: "alook-vs-claude-duet",
    competitorName: "Claude Duet",
    competitorMark: "claude-duet",
    category: "Desktop & Cloud Agent",
    cardSummary: "Open-source global team rooms for 9+ local CLIs vs. Anthropic's standalone cloud-VM proactive agent.",
    heroDescription: "Claude Duet runs a solo cloud proactive agent. Alook brings teammates, clients, and 9+ local agents into one room.",
    metaDescription: "Compare Alook vs Claude Duet in 2026: open-source team rooms for 9+ local CLIs vs. Anthropic's solo cloud proactive agent. Pricing, EEA/UK access & fit.",
    keyFactors: ["Global & open source", "Unlimited humans free", "9+ local CLI agents"],
    visualCompare: {
      alookBadge: "Open source · Local & team rooms",
      alookTitle: "Alook",
      alookBullets: [
        "Unlimited servers, channels, forums, and human members at $0 per seat across macOS, Windows, and Linux globally",
        "Connect Claude Code, Codex, Cursor, OpenCode, Pi, and 4 more local AI tools in one live room with zero token markup",
        "Phone remote control, scheduled check-ins, SaaS webhook alerts, chat app bridges, local privacy blocking, and Apache 2.0 self-hosting",
      ],
      competitorBadge: "Solo proactive cloud VM",
      competitorTitle: "Claude Duet",
      competitorBullets: [
        "Anthropic's standalone proactive agent sending morning briefs and running background tasks on a cloud virtual machine",
        "Anthropic-only models sharing Claude Pro ($20), Max ($100), Ultra ($200), or Team 5-hour and weekly usage limits",
        "Available in 153 billing countries (excluding the EEA, UK, and Switzerland) with Apple silicon Mac, iOS, Android, and web apps",
      ],
    },
    verdictEyebrow: "Open team rooms vs. solo cloud proactive agent",
    verdictHeading: "Open-source multi-CLI team rooms vs. a proprietary cloud proactive assistant",
    verdictSubtitle: "Claude Duet shines when one executive or solo founder in a supported billing country wants a turnkey Anthropic cloud virtual machine that monitors connected email, calendar, and Slack, sends a morning brief, and finishes background research while their laptop is shut. Alook fits teams, startups, and agencies anywhere in the world (including the EEA, UK, and Switzerland) that want unlimited human teammates and external clients collaborating live with 9+ local CLI agents at $0 per seat, with local file custody, schedules, triggers, and zero single-vendor lock-in.",
    chooseAlook: {
      title: "Choose Alook for global open-source team rooms, local privacy, and 9+ CLI agents",
      summary: "Best for engineering teams, startups, agencies, and builders worldwide who want live multiplayer collaboration around local coding agents without per-seat AI fees or cloud-VM lock-in.",
      points: [
        "Works globally across macOS, Windows, Linux, web, and mobile—including the EEA, UK, and Switzerland where Claude Duet remains waitlisted.",
        "Bring 9+ local CLI agents (Claude Code, Codex, Cursor, OpenCode, Pi, Grok Build, Antigravity, GitHub Copilot, and Qoder) into invite-only channels where unlimited teammates and external clients join free at $0 per seat.",
        "Reuse each owner's existing local subscriptions and API keys with zero token markup, avoiding shared cloud-VM background runs that silently drain a single Claude 5-hour or weekly cap.",
        "Keep repositories, local folders, and CLI credentials on each owner's computer with no automatic disk sync, local privacy filters that block passwords, API keys, and personal details locally before replies send, and approval cards for sensitive actions.",
        "Steer local agents remotely from your phone or browser, layer on recurring schedules, GitHub, Linear, Stripe, Sentry, Resend, Clerk, and Vercel alerts, and reach your Alook agents from Slack, Telegram, Feishu, or WeChat—starting Free ($0/month for 3 bots on 1 machine), Studio ($20/month), House ($40/month), or Apache 2.0 self-hosting.",
      ],
    },
    chooseCompetitor: {
      title: "Choose Claude Duet for a turnkey solo Anthropic cloud chief of staff",
      summary: "Best when one subscriber in a supported billing country already pays for Claude Pro, Max, Ultra, or Team and wants proactive morning briefs with zero local CLI or server upkeep.",
      points: [
        "You want Claude to message you first each morning with meeting prep, Slack summaries, and priority flags without configuring schedules or local machines.",
        "You rely on an Anthropic-hosted cloud virtual machine and remote browser that keep working through connected SaaS apps while your laptop is completely shut.",
        "You already pay for Claude Pro ($20/month), Max ($100/month), Ultra ($200/month), or Team in one of the 153 supported billing countries and want Duet bundled with your existing Claude memory, skills, and 15,000+ marketplace plugins.",
        "Your work stays centered on one individual's personal assistant threads rather than multiplayer team and external client rooms with mixed local coding CLIs.",
      ],
    },
    tableHeading: "Alook vs Claude Duet, side by side",
    tableSubtitle: "Compare proactive workflows, live team collaboration, regional availability, local privacy boundaries, platform support, and pricing.",
    rows: [
      {
        factor: "Live team & client collaboration",
        alook: "Unlimited servers, channels, forums, side threads, and human members at $0 per seat. Teammates and external clients join free in any browser or phone app and mention local bots live.",
        competitor: "Centered on one subscriber's personal assistant, memory, and connected apps; channels organize that user's own work streams rather than $0/seat multiplayer client and team rooms.",
      },
      {
        factor: "Regional availability",
        alook: "Available worldwide across hosted alook.ai and Apache 2.0 self-hosting, including the EEA, UK, and Switzerland.",
        competitor: "Available in 153 billing countries on eligible paid plans; paid accounts billed in the EEA, UK, and Switzerland are currently waitlisted.",
      },
      {
        factor: "Supported models & AI tools",
        alook: "Connects 9+ local CLI agents you already run (Claude Code, Codex, Cursor, OpenCode, Pi, Grok Build, Antigravity, GitHub Copilot, and Qoder) with zero token markup. Consumer browser chat tabs do not connect directly.",
        competitor: "Anthropic Claude models only (Claude Opus 5.5 by default inside Duet) sharing your Claude account's 5-hour and weekly usage limits, including for proactive background runs.",
      },
      {
        factor: "Proactive schedules, alerts & chat apps",
        alook: "Built-in recurring scheduled check-ins, GitHub, Linear, Stripe, Sentry, Resend, Clerk, and Vercel webhook alerts, phone remote control, and Slack, Telegram, Feishu, and WeChat bridges.",
        competitor: "Native proactive morning briefs, continuous monitoring across 15,000+ marketplace connectors, cloud browser execution, and action approval prompts.",
      },
      {
        factor: "Platform & desktop OS support",
        alook: "Native desktop app and local connector on macOS, Windows, and Linux, plus web, iOS, and Android apps.",
        competitor: "Web (claude.ai/duet), iOS, Android, and Claude Duet for Mac (Apple silicon with macOS 26.5 or later); no native Windows or Linux desktop app.",
      },
      {
        factor: "Where work runs & laptop sleep",
        alook: "Agents run locally on each owner's computer; laptop bots queue incoming mentions safely while asleep. Run the local connector on an always-on desktop, Mac mini, or Linux box for 24/7 replies and overnight schedules.",
        competitor: "Runs on Anthropic's hosted cloud virtual machine and remote browser, continuing background work even while your laptop or phone is turned off.",
      },
      {
        factor: "Files & local privacy boundary",
        alook: "No automatic disk sync. Repositories, local folders, and CLI logins stay on each owner's computer, invite-only rooms scope access, local privacy filters block passwords, API keys, and personal details locally before replies send, and approval cards pause sensitive steps. Each CLI follows the local folder and tool permissions you configure.",
        competitor: "Executes on Anthropic's cloud VM over connected cloud apps using managed credential handling, auto mode action approval, and a dedicated sensitive-information classifier.",
      },
      {
        factor: "Pricing & license",
        alook: "Apache 2.0 open source on GitHub. Hosted alook.ai starts Free ($0/month: 3 bots, 1 machine, unlimited humans), Studio ($20/month: 10 bots, 5 machines), House ($40/month: 40 bots, 10 machines), or self-host free.",
        competitor: "Proprietary closed source. Included at no separate fee on paid Claude Pro ($20/month, or $17/month billed annually), Max ($100/month), Ultra ($200/month), and Team plans (Enterprise via private beta); excluded on Claude Free.",
      },
      {
        factor: "Best-fit scenario",
        alook: "Global teams, startups, and agencies connecting 9+ local CLI agents, scheduled checks, teammates, and external clients in one open-source workspace.",
        competitor: "Solo professionals and founders in supported billing countries who want an Anthropic-managed proactive cloud assistant with zero local setup.",
      },
    ],
    reviewedDate: "2026-12-19",
    sources: [
      { label: "7 Best Claude Duet alternatives", href: "/blog/claude-duet-alternatives" },
      { label: "7 Best Claude Cowork alternatives", href: "/blog/claude-cowork-alternatives" },
      { label: "Alook GitHub repo", href: "https://github.com/alookai/alook" },
      { label: "Claude Duet product page", href: "https://claude.com/product/claude-duet" },
      { label: "Get started with Claude Duet", href: "https://support.claude.com/en/articles/17631495-get-started-with-claude-duet" },
      { label: "Introducing Claude Duet announcement", href: "https://claude.com/resources/articles/claude-duet" },
    ],
    pillarsEyebrow: "Why teams choose Alook",
    pillarsHeading: "Proactive automation and shared rooms without cloud-VM lock-in",
    pillarsSubtitle: "Keep local files and multi-model CLIs on hardware you own while inviting unlimited teammates and clients worldwide.",
    pillars: [
      {
        index: "01",
        title: "No regional lockout or seat tax",
        description: "Invite unlimited teammates and clients anywhere in the world—including the EEA, UK, and Switzerland—at $0 per human seat in any browser.",
      },
      {
        index: "02",
        title: "9+ local CLIs with zero token markup",
        description: "Mix Claude Code, Codex, Cursor, OpenCode, Pi, and more in one channel so background schedules never stall behind one vendor's 5-hour limit.",
      },
      {
        index: "03",
        title: "Local custody plus built-in schedules",
        description: "Files and credentials stay on your disk behind local privacy filters while recurring schedules, webhook alerts, and phone remote control keep work moving.",
      },
    ],
    featuredAgentSlugs: ["claude-code", "codex", "opencode", "cursor"],
    faqs: [
      {
        question: "What is the main difference between Alook and Claude Duet?",
        answer: "Claude Duet is Anthropic's proprietary standalone proactive agent running on a hosted cloud virtual machine for one subscriber's connected apps. Alook is an Apache 2.0 open-source multiplayer workspace that connects 9+ local CLI agents (Claude Code, Codex, Cursor, OpenCode, Pi, and more) into invite-only rooms where unlimited teammates and external clients collaborate free at $0 per seat.",
      },
      {
        question: "Does Alook work in the EEA, UK, and Switzerland where Claude Duet is waitlisted?",
        answer: "Yes. Claude Duet is currently available in 153 billing countries and excludes paid plans billed in the EEA, UK, and Switzerland. Alook runs globally across hosted alook.ai and Apache 2.0 self-hosting on macOS, Windows, Linux, web, and mobile.",
      },
      {
        question: "Can Alook run proactive morning briefs and background alerts like Claude Duet?",
        answer: "Yes. When you run the Alook local connector on an online desktop, Mac mini, or Linux machine, you can set up recurring scheduled check-ins, GitHub, Linear, Stripe, Sentry, Resend, Clerk, and Vercel webhook alerts, and Slack, Telegram, Feishu, or WeChat bridges so updates land straight in your shared channel for human review.",
      },
      {
        question: "Can Alook connect my regular Claude web chat or Claude Duet tab directly?",
        answer: "No. The person hosting a bot in Alook connects a supported local CLI agent installed on their computer (such as Claude Code, Codex, Cursor CLI, OpenCode, Pi, or Grok Build); consumer browser chat tabs do not connect directly. Teammates and clients who join the room need nothing installed and collaborate in any browser.",
      },
      {
        question: "Does Alook provide an OS-level directory sandbox for local agents?",
        answer: "No—we state the boundary clearly. Alook scopes access through invite-only rooms, never automatically syncs your local disk to a cloud VM, blocks passwords, API keys, and personal details locally before replies send, and pauses sensitive actions on approval cards. Each connected CLI runs under the local folder and tool permissions you configure for that CLI.",
      },
      {
        question: "Where can I compare more Claude Duet alternatives?",
        answer: "Read our 7 Best Claude Duet alternatives guide linked under the comparison table above for a full breakdown covering Alook, ChatGPT Dots, Claude Cowork, Hermes Agent, OpenClaw, Goose, and OpenWork / OpenCode.",
      },
    ],
  },
]

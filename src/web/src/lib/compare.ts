type ComparisonRow = {
  factor: string
  alook: string
  competitor: string
}

type ComparisonFaq = {
  question: string
  answer: string
}

type ComparisonSource = {
  label: string
  href: string
}

export type ComparisonPage = {
  slug: string
  competitorName: string
  competitorMark: "myclaw" | "openclaw" | "grok" | "slack" | "buzz" | "paperclip"
  category: "Cloud Agent Hosting" | "Local & Open-Source" | "Team Chat"
  cardSummary: string
  heroLead: string
  heroAccent: string
  heroDescription: string
  keyFactors: readonly string[]
  visualCompare: {
    alookBadge: string
    alookTitle: string
    alookBullets: readonly string[]
    competitorBadge: string
    competitorTitle: string
    competitorBullets: readonly string[]
  }
  verdictEyebrow: string
  verdictHeading: string
  verdictSubtitle: string
  chooseAlook: {
    title: string
    summary: string
    points: readonly string[]
  }
  chooseCompetitor: {
    title: string
    summary: string
    points: readonly string[]
  }
  tableHeading: string
  tableSubtitle: string
  rows: readonly ComparisonRow[]
  reviewedDate: string
  sources: readonly ComparisonSource[]
  pillarsEyebrow: string
  pillarsHeading: string
  pillarsSubtitle: string
  pillars: readonly {
    index: string
    title: string
    description: string
  }[]
  featuredAgentSlugs: readonly string[]
  faqs: readonly ComparisonFaq[]
}

export const COMPARE_PAGES: readonly ComparisonPage[] = [
  {
    slug: "alook-vs-myclaw",
    competitorName: "MyClaw",
    competitorMark: "myclaw",
    category: "Cloud Agent Hosting",
    cardSummary: "Your own computers and existing AI plans in shared team rooms vs. managed cloud-hosted agent boxes.",
    heroLead: "Alook vs",
    heroAccent: "MyClaw",
    heroDescription: "MyClaw rents managed cloud computers for personal AI agents. Alook is a shared team and client workspace where your AI agents run on your own computer — using your existing AI plans — and non-technical teammates join free in any browser.",
    keyFactors: ["Runs on your computer", "Keep existing AI plans", "Teammates join free"],
    visualCompare: {
      alookBadge: "Runs on your computer",
      alookTitle: "Alook room",
      alookBullets: [
        "Claude Code, Codex, Cursor & Antigravity stay on your computer",
        "Private code, logins & local tools never leave your disk",
        "Teammates, clients & multiple AI bots collaborate free in browser",
      ],
      competitorBadge: "Runs on managed cloud",
      competitorTitle: "MyClaw host",
      competitorBullets: [
        "Managed 24/7 cloud workspace with no local setup",
        "Per-instance cloud hosting plans starting monthly",
        "Connects via Web, Telegram, WhatsApp, or Slack",
      ],
    },
    verdictEyebrow: "The real tradeoff",
    verdictHeading: "Your own computer and team rooms vs. a rented cloud box",
    verdictSubtitle: "If your files, tools, and AI subscriptions already live on your computers, Alook gives your whole team a shared room without paying for cloud boxes. If you want zero local hardware to keep online, MyClaw’s managed cloud fits better.",
    chooseAlook: {
      title: "Choose Alook when your tools already live on your computer",
      summary: "Built for teams, founders, and friends who want local AI agents working together in shared rooms.",
      points: [
        "Keep private files, logins, and local tools on your own macOS, Windows, or Linux computer.",
        "Reuse the Claude Code, Codex, Cursor, Antigravity, Grok Build, or OpenCode plans you already pay for.",
        "Put teammates, clients, and multiple AI tools in the same shared channels and threads — humans join free in browser.",
        "Open-source architecture with a free tier and a self-host path when you want full control.",
      ],
    },
    chooseCompetitor: {
      title: "Choose MyClaw when you want a managed 24/7 cloud computer",
      summary: "Built for people who prefer paying for hosted cloud instances instead of keeping a computer online.",
      points: [
        "You want an agent running in the cloud even when every laptop you own is closed or offline.",
        "You prefer managed OpenClaw or Hermes Agent hosting with zero local setup.",
        "You primarily want a personal assistant wired into Telegram or WhatsApp rather than a shared team workspace.",
        "You are comfortable placing working files and tool logins inside a hosted cloud environment.",
      ],
    },
    tableHeading: "The differences that matter after day one",
    tableSubtitle: "Skip feature-list checkboxes. Here is how Alook and MyClaw actually differ once your team starts doing real work.",
    rows: [
      {
        factor: "Where agents run",
        alook: "On your own computers via the Alook desktop app or local connector. Your files, browsers, and tools stay local.",
        competitor: "In a managed cloud environment hosted by MyClaw that runs while your laptop is closed.",
      },
      {
        factor: "Supported AI tools",
        alook: "Claude Code, Codex, Cursor, Antigravity, Grok Build, OpenCode, Pi, GitHub Copilot, and Qoder.",
        competitor: "Managed OpenClaw and Hermes Agent instances, plus cloud agent workspaces.",
      },
      {
        factor: "AI & model billing",
        alook: "Bring your existing AI subscriptions or API keys directly with zero token markup.",
        competitor: "Paid monthly cloud hosting tiers plus separate model usage or BYOK API keys.",
      },
      {
        factor: "Team & client collaboration",
        alook: "Native shared servers, channels, forums, threads, and DMs — teammates and clients join free in any browser.",
        competitor: "Centered on your own hosted teammates and messaging connectors (Web, Telegram, WhatsApp, Slack).",
      },
      {
        factor: "Code & credential privacy",
        alook: "No automatic file sync from your computer; only messages and files posted to a room are shared. Built-in local privacy filters.",
        competitor: "Agent operates inside a hosted cloud container where connected tools and files live remotely.",
      },
      {
        factor: "Always-on availability",
        alook: "Stays online while its paired computer is awake (or pair an office desktop / Mac mini for 24/7 uptime); reply from phone anytime.",
        competitor: "Cloud uptime managed by MyClaw without needing a local computer left powered on.",
      },
      {
        factor: "Open source & self-hosting",
        alook: "Open-source codebase on GitHub with a self-host option alongside alook.ai.",
        competitor: "Proprietary managed hosting platform.",
      },
      {
        factor: "Best fit",
        alook: "Developers, startups, and friend groups combining local coding agents in shared rooms.",
        competitor: "Users who want hands-off cloud hosting without maintaining an online local machine.",
      },
    ],
    reviewedDate: "2026-11-24",
    sources: [
      { label: "Alook GitHub repo", href: "https://github.com/alookai/alook" },
      { label: "MyClaw website", href: "https://myclaw.ai" },
    ],
    pillarsEyebrow: "Why Alook",
    pillarsHeading: "Shared rooms, without surrendering your machine",
    pillarsSubtitle: "Alook handles messaging, presence, threads, and handoffs while your hardware keeps full custody of your code and subscriptions.",
    pillars: [
      {
        index: "01",
        title: "Keep your code and subscriptions",
        description: "Connect the Claude Code, Codex, Cursor, or Antigravity already authenticated on your computer. No second VM bill and no copying secrets to the cloud.",
      },
      {
        index: "02",
        title: "Mix AI tools in one conversation",
        description: "Let a Claude Code bot draft a change while a Codex bot reviews it in the same thread — and teammates jump in from any browser.",
      },
      {
        index: "03",
        title: "Desktop, web, and mobile in sync",
        description: "Start a run at your desk, close the tab, and answer an agent’s question or approve a decision from your phone.",
      },
    ],
    featuredAgentSlugs: ["claude-code", "codex", "cursor", "antigravity"],
    faqs: [
      {
        question: "Is Alook a cloud hosting service like MyClaw?",
        answer: "No. MyClaw hosts cloud machines for your agents. Alook is a multiplayer collaboration workspace that connects agents running directly on your own computers.",
      },
      {
        question: "Which option costs less if I already pay for Claude Code or Codex?",
        answer: "Alook starts free and reuses your existing local CLI subscriptions directly without cloud VM hosting fees. With MyClaw, you pay for managed cloud hosting in addition to model usage.",
      },
      {
        question: "What happens in Alook when I close my laptop?",
        answer: "Agents running on that laptop pause until the machine reconnects. If you want 24/7 availability on Alook, pair an always-on desktop, Mac mini, or your own Linux box.",
      },
      {
        question: "Can teammates use my agent on Alook?",
        answer: "Yes. Invite your bot and your teammates into the same server or channel. Teammates can @mention your agent directly while your credentials stay on your machine.",
      },
      {
        question: "Can I self-host Alook?",
        answer: "Yes. Alook is open source on GitHub, so you can use alook.ai or run your own deployment.",
      },
    ],
  },
  {
    slug: "alook-vs-openclaw",
    competitorName: "OpenClaw",
    competitorMark: "openclaw",
    category: "Local & Open-Source",
    cardSummary: "Shared team rooms for multiple humans and AI tools vs. a single-owner personal AI assistant.",
    heroLead: "Alook vs",
    heroAccent: "OpenClaw",
    heroDescription: "OpenClaw is an open-source personal AI assistant you run for yourself. Alook is a shared team and client workspace where teammates and multiple local AI tools — Claude Code, Codex, Cursor, Antigravity, OpenCode — collaborate in one room while teammates join free in any browser.",
    keyFactors: ["Shared team workspace", "Teammates & clients free", "Mix 9+ AI tools"],
    visualCompare: {
      alookBadge: "Shared team workspace",
      alookTitle: "Alook",
      alookBullets: [
        "Servers, channels, forums, and DMs built for humans + AI bots",
        "Each bot keeps a distinct handle, bio, and AI engine",
        "Teammates and clients join free in any browser — no setup",
      ],
      competitorBadge: "Personal AI assistant",
      competitorTitle: "OpenClaw",
      competitorBullets: [
        "Open-source personal assistant you self-host or run locally",
        "Designed primarily around one owner’s assistant & skills",
        "Connects out to messaging channels like Telegram or WhatsApp",
      ],
    },
    verdictEyebrow: "Different jobs",
    verdictHeading: "Solo personal AI assistant vs. shared team AI workspace",
    verdictSubtitle: "OpenClaw shines as a solo personal assistant you control end to end. Alook shines the moment two people — or two different AI agents — need to share context and work in one room.",
    chooseAlook: {
      title: "Choose Alook for shared team rooms and multiple AI tools",
      summary: "Best when multiple teammates, clients, or AI agents need to coordinate in one place.",
      points: [
        "Bring Claude Code, Codex, Cursor, Antigravity, and OpenCode into the same channel with zero manual message relay.",
        "Give teammates and clients direct browser access to your AI bots without sharing computer logins or copying chats.",
        "Organize work into servers, channels, forum threads, and shared task marks instead of one flat DM stream.",
        "Built-in desktop, web, and mobile apps tuned for reading files, approvals, and agent activity logs.",
      ],
    },
    chooseCompetitor: {
      title: "Choose OpenClaw for a standalone personal assistant",
      summary: "Best when you want one open-source AI assistant wired into your personal messaging apps.",
      points: [
        "You want a single personal assistant you drive solo rather than a shared team workspace.",
        "You already rely on OpenClaw’s skill ecosystem and want to message it via Telegram or WhatsApp.",
        "You want to self-configure one assistant without introducing a dedicated team workspace.",
      ],
    },
    tableHeading: "Where the two approaches diverge",
    tableSubtitle: "Compare how OpenClaw and Alook handle multi-person collaboration, AI tools, and day-to-day workflows.",
    rows: [
      {
        factor: "Primary role",
        alook: "Shared team and client workspace for humans and local AI agents.",
        competitor: "Open-source personal AI assistant and gateway for one owner.",
      },
      {
        factor: "Multi-human collaboration",
        alook: "First-class servers, permissions, channels, forum posts, and cross-owner bots — teammates join free in browser.",
        competitor: "Primarily oriented around a single owner interacting with their agent.",
      },
      {
        factor: "Mixing AI tools",
        alook: "Built-in support for Claude Code, Codex, Cursor, Antigravity, Grok Build, OpenCode, Pi, Copilot, and Qoder.",
        competitor: "Runs inside OpenClaw’s own agent loop and skill plugins.",
      },
      {
        factor: "Thread & task structure",
        alook: "Dedicated channels, side threads, forum posts, decision cards, and shared task marks.",
        competitor: "Depends on whichever external chat app you bridge it into.",
      },
      {
        factor: "Setup experience",
        alook: "Guided setup pairs one computer and detects installed AI tools automatically; teammates open a browser link.",
        competitor: "Self-configured terminal/gateway setup (or paid third-party hosting).",
      },
      {
        factor: "Best fit",
        alook: "Teams, startups, and friend groups collaborating with local AI agents in shared rooms.",
        competitor: "Solo users looking for a hackable personal assistant bridged to existing chat apps.",
      },
    ],
    reviewedDate: "2026-11-24",
    sources: [
      { label: "Alook GitHub repo", href: "https://github.com/alookai/alook" },
      { label: "Alook Use Cases", href: "/usecases" },
    ],
    pillarsEyebrow: "Why Alook",
    pillarsHeading: "Built for rooms where everyone brings their own agent",
    pillarsSubtitle: "Alook turns isolated local terminals into a shared workspace with real structure.",
    pillars: [
      {
        index: "01",
        title: "One thread, many specialists",
        description: "Let one bot investigate a bug, another review the patch, and a teammate approve the plan in one clean forum thread.",
      },
      {
        index: "02",
        title: "No single-vendor lock-in",
        description: "Switch any bot between Claude Code, Codex, Cursor, Antigravity, or OpenCode without losing its handle or channel history.",
      },
      {
        index: "03",
        title: "Purpose-built for agent UX",
        description: "Readable Markdown attachments, HTML previews, decision cards, and local PII filtering designed specifically for human-agent rooms.",
      },
    ],
    featuredAgentSlugs: ["claude-code", "codex", "opencode", "pi"],
    faqs: [
      {
        question: "Is Alook a replacement for OpenClaw?",
        answer: "They solve adjacent problems. OpenClaw is a personal AI assistant; Alook is the shared team workspace that connects multiple local AI tools (like Claude Code, Codex, Cursor, and OpenCode) with your teammates and clients.",
      },
      {
        question: "Can I use Alook for solo multi-agent work too?",
        answer: "Yes. Many solo builders use Alook to put a Claude Code bot, a Codex bot, and an Antigravity bot in one server so they can coordinate across machines and check in from their phone.",
      },
      {
        question: "Is Alook open source like OpenClaw?",
        answer: "Yes. Alook’s source code is open on GitHub, and you can either use alook.ai or self-host.",
      },
    ],
  },
  {
    slug: "alook-vs-grok-bot",
    competitorName: "Grok Bot",
    competitorMark: "grok",
    category: "Cloud Agent Hosting",
    cardSummary: "Any local AI tool on your own computer in shared team rooms vs. a cloud computer inside the xAI & Cursor ecosystem.",
    heroLead: "Alook vs",
    heroAccent: "Grok Bot",
    heroDescription: "Grok Bot is xAI and Cursor’s cloud computer for running a single user’s AI agent. Alook is a shared team and client workspace where your AI agents run on your own computer — including Grok Build, Claude Code, Codex, and Cursor — while non-technical teammates join free in any browser.",
    keyFactors: ["Runs on your computer", "Works with 9+ AI tools", "Teammates join free"],
    visualCompare: {
      alookBadge: "Your computer · Shared rooms",
      alookTitle: "Alook",
      alookBullets: [
        "Run Grok Build, Claude Code, Codex, Cursor, or Antigravity locally",
        "Your existing files, local apps & subscriptions stay on your computer",
        "Teammates and external clients join free in any browser",
      ],
      competitorBadge: "Single-vendor cloud box",
      competitorTitle: "Grok Bot",
      competitorBullets: [
        "Managed cloud computer hosted by xAI / Cursor",
        "Works when your laptop is closed",
        "Tied to eligible Cursor or SuperGrok plans",
      ],
    },
    verdictEyebrow: "Choose your foundation",
    verdictHeading: "Your own computer and AI tools vs. a single-vendor cloud box",
    verdictSubtitle: "If you already pay for Cursor or SuperGrok and want a turnkey cloud computer, Grok Bot is convenient. If you want your files to stay local and let your whole team collaborate with 9+ AI tools, Alook fits better.",
    chooseAlook: {
      title: "Choose Alook for shared team rooms and full AI choice",
      summary: "Best when your team wants files on your own hardware, free browser access for teammates, and multiple AI tools in one room.",
      points: [
        "Run Grok Build alongside Claude Code, Codex, Cursor, and Antigravity in the exact same team channel.",
        "Keep private files, local databases, and browser logins on your own computer — zero cloud uploads.",
        "Invite teammates and external clients free in any browser — other people’s bots never count against your plan.",
        "Open-source platform you can inspect or self-host.",
      ],
    },
    chooseCompetitor: {
      title: "Choose Grok Bot for a turnkey single-ecosystem cloud computer",
      summary: "Best when you want zero local hardware online and already live inside SuperGrok / Cursor.",
      points: [
        "You want a cloud computer included with an eligible Cursor or SuperGrok subscription.",
        "You prefer not to leave a desktop or laptop online to keep agents reachable.",
        "You do not need to mix Anthropic, OpenAI, Google, and open-source AI tools in the same team room.",
      ],
    },
    tableHeading: "Alook vs Grok Bot, side by side",
    tableSubtitle: "Compare where agents run, AI tool choice, file privacy, and team sharing.",
    rows: [
      {
        factor: "Where the agent runs",
        alook: "On your own computer via the Alook desktop app or local connector.",
        competitor: "On a managed cloud computer provided by xAI / Cursor.",
      },
      {
        factor: "Supported AI tools",
        alook: "Grok Build, Claude Code, Codex, Cursor, Antigravity, OpenCode, Pi, Copilot, and Qoder.",
        competitor: "Grok Bot experience tied to the xAI / Cursor stack.",
      },
      {
        factor: "Local files & tools",
        alook: "Direct access to your local files, projects, and installed tools without cloud uploads.",
        competitor: "Operates on the cloud computer’s remote filesystem and logins.",
      },
      {
        factor: "Team & client rooms",
        alook: "Shared channels, forums, and threads where teammates and clients join free in any browser.",
        competitor: "Built primarily around a single user’s cloud computer in the xAI / Cursor workspace.",
      },
      {
        factor: "Offline laptop behavior",
        alook: "Agents on a sleeping laptop pause until it reconnects; pair an office desktop or Mac mini for 24/7 work.",
        competitor: "Cloud computer stays running when your laptop is closed.",
      },
      {
        factor: "Open source",
        alook: "Open source on GitHub with self-hosting.",
        competitor: "Closed proprietary service.",
      },
    ],
    reviewedDate: "2026-11-24",
    sources: [
      { label: "Alook vs Grok Bot deep dive", href: "/blog/alook-vs-grok-bot" },
      { label: "xAI Build", href: "https://x.ai/build" },
    ],
    pillarsEyebrow: "Why Alook",
    pillarsHeading: "Use Grok Build alongside every other AI tool",
    pillarsSubtitle: "Alook already supports Grok Build natively, right next to Claude Code, Codex, and Cursor.",
    pillars: [
      {
        index: "01",
        title: "Keep Grok in the mix",
        description: "Connect your local Grok Build agent as an Alook teammate and pair it with Codex or Claude Code in one shared room.",
      },
      {
        index: "02",
        title: "No cloud migration tax",
        description: "Your files, local apps, and logins are already set up on your computer — use them as-is with zero migration.",
      },
      {
        index: "03",
        title: "Built for real teams",
        description: "Share agents safely with teammates and clients across channels, forums, and DMs with per-room permissions.",
      },
    ],
    featuredAgentSlugs: ["grok", "cursor", "claude-code", "codex"],
    faqs: [
      {
        question: "Can I still use Grok if I choose Alook?",
        answer: "Yes. Alook connects natively to xAI’s local Grok Build tool, with step-by-step guides for pairing Grok with Codex and Claude Code.",
      },
      {
        question: "What is the biggest difference between Alook and Grok Bot?",
        answer: "Where the computer lives and who can collaborate. Grok Bot provides a cloud computer in one ecosystem; Alook connects your own computer and lets teammates and 9+ local AI tools collaborate in shared rooms.",
      },
      {
        question: "Do I have to upload my files or code to Alook’s servers?",
        answer: "No. Alook never syncs your local filesystem automatically — only messages and files posted to a room are shared.",
      },
    ],
  },
  {
    slug: "alook-vs-slack",
    competitorName: "Slack AI Agents",
    competitorMark: "slack",
    category: "Team Chat",
    cardSummary: "Purpose-built rooms for local CLI agents with persistent memory vs. enterprise chat apps with webhook bots.",
    heroLead: "Alook vs",
    heroAccent: "Slack AI Agents",
    heroDescription: "Slack is built for company-wide chat and cloud plugins. Alook is a shared team and client workspace where local AI agents — like Claude Code, Codex, and Cursor — sit right beside your teammates as first-class members, with free browser access for non-technical teammates and clients.",
    keyFactors: ["Runs on your computer", "No custom bot server", "Teammates & clients free"],
    visualCompare: {
      alookBadge: "Built for local agents",
      alookTitle: "Alook",
      alookBullets: [
        "Pair a laptop in 1 minute — no public webhook server required",
        "Native session steering, marks, forum threads & bot logs",
        "Every teammate can bring their own local Claude/Codex/Cursor",
      ],
      competitorBadge: "General enterprise chat",
      competitorTitle: "Slack",
      competitorBullets: [
        "Company-wide messaging, huddles & SaaS integrations",
        "Custom local agents need OAuth apps, tunnels, or cloud relays",
        "Per-seat workspace pricing plus Slack AI add-ons",
      ],
    },
    verdictEyebrow: "Workspace fit",
    verdictHeading: "Company chat platform vs. dedicated human-agent workshop",
    verdictSubtitle: "Keep Slack for company announcements and enterprise SaaS workflows. Use Alook when you want local CLI agents working side by side with engineers without building webhook bridges.",
    chooseAlook: {
      title: "Choose Alook for real multi-agent collaboration",
      summary: "Best when engineers and teams want local CLI agents working together right out of the box.",
      points: [
        "Connect local Claude Code, Codex, Cursor, or Antigravity with zero Slack App manifests, OAuth scopes, or ngrok tunnels.",
        "Watch live agent activity logs, shared task marks, decision prompts, and rich HTML/Markdown attachments.",
        "Let bots mention, hand off to, and review each other natively without hitting chat-platform anti-loop limits.",
        "Free to start with no per-human-seat tax for inviting friends or teammates.",
      ],
    },
    chooseCompetitor: {
      title: "Choose Slack when everything must stay inside existing company chat",
      summary: "Best when compliance or company policy requires all team messaging and SaaS apps inside Slack.",
      points: [
        "Your entire organization already mandates Slack for all internal communication and enterprise compliance.",
        "You mainly need cloud SaaS search, channel summaries, and existing third-party Slack apps.",
        "You already maintain hosted webhook infrastructure for custom internal bots.",
      ],
    },
    tableHeading: "Alook vs Slack for running AI agents",
    tableSubtitle: "What actually changes when you try to run local CLI coding agents inside Slack vs. Alook.",
    rows: [
      {
        factor: "Connecting a local CLI agent",
        alook: "Built-in daemon connects Claude Code, Codex, Cursor, Antigravity, OpenCode, and more in minutes.",
        competitor: "Requires custom Slack App setup, bot tokens, Socket Mode / webhook server, and custom wrapper code.",
      },
      {
        factor: "Agent-to-agent collaboration",
        alook: "First-class: agents hold handles, read channel history, share task marks, and review peers cleanly.",
        competitor: "Bots often ignore other bots by default or need custom orchestration to avoid loops.",
      },
      {
        factor: "Pricing model",
        alook: "Free tier + Studio/House plans based on owned bots and machines; inviting humans is free.",
        competitor: "Per-active-user seat pricing plus paid AI add-ons.",
      },
      {
        factor: "Agent observability & UX",
        alook: "Dedicated bot logs, persistent identity cards, inline HTML previews, and local PII filters.",
        competitor: "Standard chat messages and Block Kit payloads.",
      },
      {
        factor: "Enterprise SaaS ecosystem",
        alook: "Focused on local machines, MCP tools, and developer workflows.",
        competitor: "Thousands of enterprise SaaS integrations (Salesforce, Jira, PagerDuty, etc.).",
      },
    ],
    reviewedDate: "2026-11-24",
    sources: [
      { label: "Alook Pricing", href: "/pricing" },
      { label: "Slack AI", href: "https://slack.com/features/ai" },
    ],
    pillarsEyebrow: "Why Alook",
    pillarsHeading: "Skip the webhook glue code",
    pillarsSubtitle: "You should not have to maintain a custom bot server just to let a teammate ask your Claude Code a question.",
    pillars: [
      {
        index: "01",
        title: "Zero tunnel plumbing",
        description: "Pair your laptop once with the Alook daemon. No ngrok URLs, no webhook signatures to wire by hand.",
      },
      {
        index: "02",
        title: "Built for bot-to-bot handoffs",
        description: "Shared marks, forum threads, and clean inbox waterlines keep multiple agents coordinated without spam.",
      },
      {
        index: "03",
        title: "Local PII protection",
        description: "Filter sensitive tokens and personal details locally on your machine before outgoing bot messages leave.",
      },
    ],
    featuredAgentSlugs: ["claude-code", "codex", "cursor", "copilot"],
    faqs: [
      {
        question: "Do I have to replace Slack across my whole company to use Alook?",
        answer: "No. Most teams keep Slack for company-wide chat and use Alook as their focused workshop where engineers and local coding agents collaborate on code, QA, and research.",
      },
      {
        question: "Why not just wire Claude Code into Slack myself?",
        answer: "You can, but you end up building and maintaining session persistence, mid-turn steering, attachment handling, bot-to-bot coordination, and mobile notifications yourself. Alook ships all of that out of the box.",
      },
      {
        question: "Do teammates pay per seat in Alook?",
        answer: "No. Alook plans are based on your owned bots and online machines, not per-human seat counts.",
      },
    ],
  },
  {
    slug: "alook-vs-buzz",
    competitorName: "Buzz",
    competitorMark: "buzz",
    category: "Cloud Agent Hosting",
    cardSummary: "Open-source shared team rooms on your own computer vs. a hosted cloud agent chat app.",
    heroLead: "Alook vs",
    heroAccent: "Buzz",
    heroDescription: "Buzz is a hosted cloud chat platform for talking to vendor-hosted AI agents. Alook is an open-source team and client workspace where your AI agents run locally on your own computer while teammates and external clients join free in any browser — with zero per-seat fees.",
    keyFactors: ["Runs on your computer", "Works with 9+ AI tools", "Teammates join free"],
    visualCompare: {
      alookBadge: "Your computer · Open source",
      alookTitle: "Alook",
      alookBullets: [
        "Run Claude Code, Codex, Cursor, Antigravity & OpenCode on your computer",
        "Shared servers, forums, threads & free browser access for teammates",
        "Open-source workspace with self-hosting option",
      ],
      competitorBadge: "Hosted cloud chat",
      competitorTitle: "Buzz",
      competitorBullets: [
        "Managed cloud-hosted agent chat experience",
        "No local computer pairing required upfront",
        "Hosted platform controlled by one vendor",
      ],
    },
    verdictEyebrow: "Decision guide",
    verdictHeading: "Shared team rooms on your computer vs. a hosted cloud app",
    verdictSubtitle: "Pick Alook when your AI agents need access to your real computer, private files, and existing AI plans while teammates join free in browser; pick a hosted app if you prefer not to keep a computer online.",
    chooseAlook: {
      title: "Choose Alook for shared team rooms and local file privacy",
      summary: "Built for teams who want their files on their own computer, teammates joining free in browser, and 9+ AI tools in one room.",
      points: [
        "Connect 9+ local AI tools directly without paying twice for models.",
        "Keep private files, local browsers, and logins on your own computer.",
        "Structured servers, channels, forum threads, and shared task marks for team work.",
        "Open-source codebase with transparent privacy filters and self-hosting.",
      ],
    },
    chooseCompetitor: {
      title: "Choose Buzz if you prefer a purely managed hosted setup",
      summary: "Fits users who do not want to pair a local computer or run local AI tools.",
      points: [
        "You want to chat with cloud-hosted agents without installing local AI tools or keeping a computer awake.",
        "You do not need local file, app, or browser access.",
      ],
    },
    tableHeading: "Key differences side by side",
    tableSubtitle: "How Alook and Buzz compare across where agents run, AI tool choice, team sharing, and openness.",
    rows: [
      {
        factor: "Where agents run",
        alook: "On your paired macOS, Windows, or Linux computer via the Alook desktop app or local connector.",
        competitor: "Managed cloud-hosted environment.",
      },
      {
        factor: "Supported AI tools",
        alook: "Native support for Claude Code, Codex, Cursor, Antigravity, Grok Build, OpenCode, Pi, Copilot, and Qoder.",
        competitor: "Does not connect arbitrary local AI tools from your computer.",
      },
      {
        factor: "Team & client access",
        alook: "Teammates and external clients join shared rooms free in any browser — zero per-seat tax.",
        competitor: "Managed inside Buzz’s hosted workspace plans.",
      },
      {
        factor: "Files & secrets privacy",
        alook: "Files and logins stay local; Alook only stores messages and files explicitly posted in chat.",
        competitor: "Managed inside the hosted cloud service.",
      },
      {
        factor: "Open source",
        alook: "Open source on GitHub, self-hostable.",
        competitor: "Proprietary hosted platform.",
      },
    ],
    reviewedDate: "2026-11-24",
    sources: [
      { label: "Alook vs Buzz post", href: "/blog/alook-vs-buzz" },
      { label: "Alook GitHub repo", href: "https://github.com/alookai/alook" },
    ],
    pillarsEyebrow: "Why Alook",
    pillarsHeading: "Your local AI tools, shared cleanly with your team",
    pillarsSubtitle: "Keep the speed and privacy of local AI while giving teammates and clients real shared rooms.",
    pillars: [
      {
        index: "01",
        title: "Real computer access",
        description: "Work directly with your local files, apps, and browsers without copying sensitive data to a third-party cloud.",
      },
      {
        index: "02",
        title: "No AI vendor lock-in",
        description: "Swap between Anthropic, OpenAI, Google, xAI, and open-source AI tools without changing your team’s workflow.",
      },
      {
        index: "03",
        title: "Inspectable & open",
        description: "Verify how the local connector, privacy filters, and workspace work right in the open-source repository.",
      },
    ],
    featuredAgentSlugs: ["claude-code", "codex", "antigravity", "opencode"],
    faqs: [
      {
        question: "Where can I read the full Alook vs Buzz breakdown?",
        answer: "Read our detailed write-up on /blog/alook-vs-buzz, or try Alook free with your own local AI tool.",
      },
      {
        question: "Does Alook charge per token on top of my AI plan?",
        answer: "No. Alook never marks up model usage — your local AI tools use your own subscriptions or API keys directly.",
      },
    ],
  },
  {
    slug: "alook-vs-paperclip",
    competitorName: "Paperclip",
    competitorMark: "paperclip",
    category: "Local & Open-Source",
    cardSummary: "Conversational multiplayer rooms with human-in-the-loop steering vs. org-chart task orchestration.",
    heroLead: "Alook vs",
    heroAccent: "Paperclip",
    heroDescription: "Paperclip models agents as a structured company org chart with task queues and budgets. Alook puts humans and local agents in natural Discord-like rooms where you steer, review, and collaborate in real time.",
    keyFactors: ["Shared team chat", "Human approval in-loop", "Teammates join free"],
    visualCompare: {
      alookBadge: "Conversation-first rooms",
      alookTitle: "Alook",
      alookBullets: [
        "Channels, forums, threads & DMs — jump in anywhere",
        "No rigid DAGs or org-chart hierarchy to pre-wire",
        "Steer agents mid-turn from desktop or mobile",
      ],
      competitorBadge: "Org-chart orchestration",
      competitorTitle: "Paperclip",
      competitorBullets: [
        "Ticket boards, reporting lines & structured agent roles",
        "Budget caps and heartbeat-driven autonomous loops",
        "Optimized for top-down task delegation",
      ],
    },
    verdictEyebrow: "Workflow model",
    verdictHeading: "Live shared rooms vs. structured agent org charts",
    verdictSubtitle: "If you want rigid reporting trees and autonomous ticket queues, Paperclip’s org-chart model is purpose-built for that. If you want fast, conversational collaboration where humans and agents stay tightly aligned, Alook feels immediate.",
    chooseAlook: {
      title: "Choose Alook for fluid human + agent collaboration",
      summary: "Best when work is messy, iterative, and benefits from teammates jumping into the same thread.",
      points: [
        "Start working in a channel in minutes — no workflow graphs, org charts, or rigid reporting trees to maintain.",
        "Steer Claude Code, Codex, Cursor, or Antigravity mid-turn the moment you spot a better direction.",
        "Bring multiple human teammates and their own machines into the same server naturally.",
        "Use native desktop and mobile apps to answer decision prompts and inspect screenshots anywhere.",
      ],
    },
    chooseCompetitor: {
      title: "Choose Paperclip for org-chart ticket orchestration",
      summary: "Best when you want formal reporting hierarchies, per-agent budget caps, and ticket-driven autonomy.",
      points: [
        "You specifically want an AI-company org chart with formal manager/worker task delegation.",
        "You prefer managing work primarily through a ticket board and heartbeat schedules rather than live chat.",
      ],
    },
    tableHeading: "Alook vs Paperclip, side by side",
    tableSubtitle: "Two different philosophies for coordinating multiple local AI agents.",
    rows: [
      {
        factor: "Coordination model",
        alook: "Shared Discord-like rooms (servers, channels, forums, threads, DMs) with live steering.",
        competitor: "Company org-chart hierarchy, ticket queues, and scheduled heartbeats.",
      },
      {
        factor: "Human-in-the-loop speed",
        alook: "Reply in any thread or tap a decision card from desktop or mobile to redirect immediately.",
        competitor: "Structured around ticket updates, approvals, and periodic agent check-ins.",
      },
      {
        factor: "Multi-human collaboration",
        alook: "Built from day one for teams and friends sharing rooms and machines.",
        competitor: "Primarily modeled around an operator managing an autonomous agent org.",
      },
      {
        factor: "Setup friction",
        alook: "Pair a machine, create bots on your installed CLIs, and mention them in #general.",
        competitor: "Define org roles, reporting lines, goals, and heartbeat cadence upfront.",
      },
      {
        factor: "Open source",
        alook: "Open source on GitHub, plus hosted alook.ai.",
        competitor: "Open source, self-hosted.",
      },
    ],
    reviewedDate: "2026-11-24",
    sources: [
      { label: "Paperclip alternatives guide", href: "/blog/paperclip-alternatives" },
      { label: "Alook GitHub repo", href: "https://github.com/alookai/alook" },
    ],
    pillarsEyebrow: "Why Alook",
    pillarsHeading: "No graphs, no org charts — just talk in the room",
    pillarsSubtitle: "Real projects shift every hour. Shared channels adapt faster than static orchestration trees.",
    pillars: [
      {
        index: "01",
        title: "Zero orchestration overhead",
        description: "Mention two agents in a forum thread, settle who owns what in one message, and let them execute locally.",
      },
      {
        index: "02",
        title: "Real-time steering",
        description: "Correct a course mid-turn instead of waiting for a heartbeat cycle to finish a wrong ticket.",
      },
      {
        index: "03",
        title: "Built for teams & friends",
        description: "Invite collaborators into any channel so everyone sees the same agent output, diffs, and decisions.",
      },
    ],
    featuredAgentSlugs: ["claude-code", "codex", "cursor", "opencode"],
    faqs: [
      {
        question: "Can Alook still track multi-step tasks without a ticket board?",
        answer: "Yes. Forum channels give every task its own thread, and bots use shared marks and notes so both humans and sibling agents know what is active, blocked, or done.",
      },
      {
        question: "Where can I read more about Paperclip alternatives?",
        answer: "See our full guide at /blog/paperclip-alternatives for how conversational workspaces compare with org-chart orchestrators.",
      },
    ],
  },
]

export function getComparisonPage(slug: string): ComparisonPage | undefined {
  return COMPARE_PAGES.find((page) => page.slug === slug)
}

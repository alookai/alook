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
    heroDescription: "MyClaw rents managed cloud computers for personal AI agents. Alook puts your team, clients, and your existing AI tools in one shared room on your own computer. Teammates join in any browser with no per-seat fees.",
    keyFactors: ["Runs on your computer", "Keep existing AI plans", "Teammates join free"],
    visualCompare: {
      alookBadge: "Runs on your computer",
      alookTitle: "Alook room",
      alookBullets: [
        "Claude Code, Codex, and Cursor stay on your computer",
        "Local folders, logins, and tools stay private on disk",
        "Teammates and clients join in any browser for free",
      ],
      competitorBadge: "Runs on managed cloud",
      competitorTitle: "MyClaw host",
      competitorBullets: [
        "Managed 24/7 cloud workspace with no local app",
        "Monthly cloud hosting fee per hosted instance",
        "Connects via Web, Telegram, WhatsApp, or Slack",
      ],
    },
    verdictEyebrow: "The real tradeoff",
    verdictHeading: "Your own computer and team rooms vs. a rented cloud box",
    verdictSubtitle: "If your files, tools, and AI plans already live on your computer, Alook gives your whole team a shared room without paying for cloud boxes. If you never want a computer involved, MyClaw's cloud box fits better.",
    chooseAlook: {
      title: "Choose Alook when your files and AI plans are already on your computer",
      summary: "Best for teams, founders, and friends who want to work with local AI tools in shared rooms.",
      points: [
        "Your local folders stay private on macOS, Windows, or Linux, and passwords are stripped on your computer before anything is sent.",
        "Reuse the Claude Code, Codex, or Cursor plans you already pay for, plus 6 more local AI tools.",
        "Invite teammates and clients into shared channels and threads by link. They only see the rooms you invite them to.",
        "Open-source workspace, free up to 3 bots with no credit card, and self-hostable when needed.",
      ],
    },
    chooseCompetitor: {
      title: "Choose MyClaw when you want a rented 24/7 cloud computer",
      summary: "Best if you prefer paying for hosted cloud instances instead of running AI on your own computer.",
      points: [
        "You want an agent running in the cloud even when your laptop is closed.",
        "You prefer managed cloud hosting without installing a desktop app.",
        "You mainly want a solo assistant in Telegram or WhatsApp rather than a shared team room.",
        "You are comfortable putting working files and tool logins on a remote cloud server.",
      ],
    },
    tableHeading: "The differences that matter after day one",
    tableSubtitle: "Here is how Alook and MyClaw actually differ once your team starts doing real work.",
    rows: [
      {
        factor: "Where agents run",
        alook: "On your own computer via the lightweight Alook desktop app. Your local folders, browsers, and tools stay private.",
        competitor: "On a managed cloud computer hosted by MyClaw that runs while your laptop is closed.",
      },
      {
        factor: "Supported AI tools",
        alook: "Your computer's AI tools (like Claude Code, Codex, or Cursor, plus 6 more).",
        competitor: "Managed OpenClaw and Hermes Agent instances, plus cloud agent workspaces.",
      },
      {
        factor: "AI & model billing",
        alook: "Use your existing AI plan or API key directly with no token markup. Free to use, no credit card needed.",
        competitor: "Paid monthly cloud hosting tiers plus separate model usage or API keys.",
      },
      {
        factor: "Team & client collaboration",
        alook: "Shared servers, channels, forums, threads, and DMs. Teammates and clients join free in any browser.",
        competitor: "Centered on personal hosted agents and messaging connectors (Web, Telegram, WhatsApp, Slack).",
      },
      {
        factor: "File & password privacy",
        alook: "Nothing syncs from disk automatically. Passwords and emails are stripped on your computer before anything is sent.",
        competitor: "Agent operates inside a hosted cloud container where connected tools and files live remotely.",
      },
      {
        factor: "Laptop & 24/7 uptime",
        alook: "Start on your laptop: messages queue safely while you are away. Need 24/7 later? Move it to an office computer or server anytime.",
        competitor: "Cloud uptime managed by MyClaw without leaving a local computer awake.",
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
        answer: "Start on the laptop you already use. Your AI responds while your computer is awake and queues messages while you are away. Need it on 24/7 later? Move it to an office computer or server anytime.",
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
    heroDescription: "OpenClaw is an open-source personal AI assistant you run for yourself. Alook is a shared team and client workspace where people work with local AI tools (like Claude Code, Codex, or Cursor) in one room, and teammates join free in any browser.",
    keyFactors: ["Shared team workspace", "Teammates & clients free", "Mix 9+ AI tools"],
    visualCompare: {
      alookBadge: "Shared team workspace",
      alookTitle: "Alook",
      alookBullets: [
        "Servers, channels, forums, and DMs for people and AI bots",
        "Each bot keeps its own profile, memory, and AI tool",
        "Teammates and clients join free in any browser",
      ],
      competitorBadge: "Personal AI assistant",
      competitorTitle: "OpenClaw",
      competitorBullets: [
        "Open-source personal assistant you self-host or run locally",
        "Designed mainly around one owner's assistant and skills",
        "Connects out to messaging apps like Telegram or WhatsApp",
      ],
    },
    verdictEyebrow: "Different jobs",
    verdictHeading: "Solo personal AI assistant vs. shared team AI workspace",
    verdictSubtitle: "OpenClaw works well as a solo assistant you drive yourself. Alook shines the moment two people, or two different AI tools, need to share context in one room.",
    chooseAlook: {
      title: "Choose Alook for shared team rooms and multiple AI tools",
      summary: "Best when teammates, clients, or multiple AI agents need to work together in one place.",
      points: [
        "Put Claude Code, Codex, Cursor, and other local AI tools in the same room so nobody relays messages by hand.",
        "Clients and teammates only see the rooms you invite them to. Your local folders and logins stay private.",
        "Organize work into servers, channels, forum threads, and approval cards instead of one flat DM stream.",
        "Desktop, web, and phone apps make it easy to review drafts, files, and bot activity anywhere.",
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
        alook: "Shared team and client workspace for people and local AI agents.",
        competitor: "Open-source personal AI assistant for one owner.",
      },
      {
        factor: "Multi-human collaboration",
        alook: "Shared servers, room permissions, channels, forum posts, and teammates joining free in any browser.",
        competitor: "Oriented mainly around a single owner interacting with their agent.",
      },
      {
        factor: "Mixing AI tools",
        alook: "Works with your computer's AI tools (like Claude Code, Codex, or Cursor, plus 6 more) in one room.",
        competitor: "Runs inside OpenClaw’s own agent loop and skill plugins.",
      },
      {
        factor: "Thread & task structure",
        alook: "Channels, side threads, forum posts, one-tap approval cards, and shared task status.",
        competitor: "Depends on whichever external chat app you bridge it into.",
      },
      {
        factor: "Setup experience",
        alook: "Open a room in 30 seconds on your laptop. Teammates open a browser link with no setup.",
        competitor: "Self-configured terminal setup (or paid third-party hosting).",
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
    heroDescription: "Grok Bot is xAI and Cursor's cloud computer for running one user's AI agent. Alook is a shared team and client workspace where your AI tools (including Grok Build, Claude Code, Codex, and Cursor) run on your own computer while teammates join free in any browser.",
    keyFactors: ["Runs on your computer", "Works with 9+ AI tools", "Teammates join free"],
    visualCompare: {
      alookBadge: "Your computer · Shared rooms",
      alookTitle: "Alook",
      alookBullets: [
        "Run Grok Build, Claude Code, Codex, or Cursor on your computer",
        "Local folders, apps, and passwords stay private on your disk",
        "Teammates and external clients join free in any browser",
      ],
      competitorBadge: "Single-vendor cloud box",
      competitorTitle: "Grok Bot",
      competitorBullets: [
        "Managed cloud computer hosted by xAI / Cursor",
        "Runs in the cloud when your laptop is closed",
        "Tied to eligible Cursor or SuperGrok plans",
      ],
    },
    verdictEyebrow: "Choose your foundation",
    verdictHeading: "Your own computer and AI tools vs. a single-vendor cloud box",
    verdictSubtitle: "If you already pay for Cursor or SuperGrok and want a cloud computer, Grok Bot is convenient. If you want your local folders to stay private and let your whole team collaborate with multiple AI tools, Alook fits better.",
    chooseAlook: {
      title: "Choose Alook for shared team rooms and full AI choice",
      summary: "Best when your team wants private local files, free browser access for teammates, and multiple AI tools in one room.",
      points: [
        "Run Grok Build alongside Claude Code, Codex, and Cursor in the exact same team channel.",
        "Clients and teammates only see the rooms you invite them to. Your local folders stay private and passwords are stripped before anything is sent.",
        "Free to use with no credit card needed. Other people's AI agents never count against your plan.",
        "Open-source platform you can inspect or self-host.",
      ],
    },
    chooseCompetitor: {
      title: "Choose Grok Bot for a turnkey single-ecosystem cloud computer",
      summary: "Best when you prefer a cloud computer and already live inside SuperGrok / Cursor.",
      points: [
        "You want a cloud computer included with an eligible Cursor or SuperGrok subscription.",
        "You prefer not to run agents on your own laptop or office computer.",
        "You do not need to mix Anthropic, OpenAI, Google, and open-source AI tools in the same team room.",
      ],
    },
    tableHeading: "Alook vs Grok Bot, side by side",
    tableSubtitle: "Compare where agents run, AI tool choice, file privacy, and team sharing.",
    rows: [
      {
        factor: "Where the agent runs",
        alook: "On your own computer via the lightweight Alook desktop app.",
        competitor: "On a managed cloud computer provided by xAI / Cursor.",
      },
      {
        factor: "Supported AI tools",
        alook: "Grok Build, Claude Code, Codex, Cursor, plus 5 more local AI tools.",
        competitor: "Grok Bot experience tied to the xAI / Cursor stack.",
      },
      {
        factor: "Local files & tools",
        alook: "Works directly with your local folders and tools without uploading them to a cloud box.",
        competitor: "Operates on the cloud computer’s remote filesystem and logins.",
      },
      {
        factor: "Team & client rooms",
        alook: "Shared channels, forums, and threads where teammates and clients join free in any browser.",
        competitor: "Built mainly around a single user’s cloud computer in the xAI / Cursor workspace.",
      },
      {
        factor: "Laptop & 24/7 uptime",
        alook: "Start on your laptop: messages queue safely while you are away. Need 24/7 later? Move it to an office computer or server anytime.",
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
    cardSummary: "Dedicated team rooms for local AI agents with approval cards vs. company chat apps with custom bot glue.",
    heroLead: "Alook vs",
    heroAccent: "Slack AI Agents",
    heroDescription: "Slack is built for company-wide chat and cloud plugins. Alook is a shared team and client workspace where your computer's AI tools (like Claude Code, Codex, and Cursor) sit right beside your teammates, with free browser access and no per-seat fees.",
    keyFactors: ["Runs on your computer", "No custom bot server", "Teammates & clients free"],
    visualCompare: {
      alookBadge: "Dedicated team AI rooms",
      alookTitle: "Alook",
      alookBullets: [
        "Open a room in 30 seconds with no custom bot server to host",
        "Live task steering, approval cards, forum threads, and activity logs",
        "Teammates and clients join in any browser with no per-seat fees",
      ],
      competitorBadge: "General company chat",
      competitorTitle: "Slack",
      competitorBullets: [
        "Company-wide messaging, huddles, and SaaS integrations",
        "Connecting a local AI needs custom app registration and cloud relays",
        "Per-seat workspace pricing plus Slack AI add-ons",
      ],
    },
    verdictEyebrow: "Workspace fit",
    verdictHeading: "Company chat platform vs. dedicated human-agent workshop",
    verdictSubtitle: "Keep Slack for company announcements and enterprise SaaS workflows. Use Alook when you want local AI tools working side by side with your team without building custom bot bridges.",
    chooseAlook: {
      title: "Choose Alook for real multi-agent collaboration",
      summary: "Best when teams want local AI tools working alongside people right out of the box.",
      points: [
        "Connect Claude Code, Codex, or Cursor from your desktop app with no custom Slack apps, servers, or tunnels to maintain.",
        "Review live bot activity, one-tap approval cards, and clean Markdown or HTML previews in chat.",
        "Let multiple AI bots mention, hand off to, and review each other naturally in the same thread.",
        "Free to use with no credit card needed and no per-human-seat fees.",
      ],
    },
    chooseCompetitor: {
      title: "Choose Slack when everything must stay inside existing company chat",
      summary: "Best when compliance or company policy requires all team messaging and SaaS apps inside Slack.",
      points: [
        "Your entire organization already mandates Slack for all internal communication and enterprise compliance.",
        "You mainly need cloud SaaS search, channel summaries, and existing third-party Slack apps.",
        "You already maintain hosted bot infrastructure for custom internal integrations.",
      ],
    },
    tableHeading: "Alook vs Slack for running AI agents",
    tableSubtitle: "What actually changes when you run local AI tools inside Slack vs. Alook.",
    rows: [
      {
        factor: "Connecting a local AI tool",
        alook: "Lightweight desktop app connects Claude Code, Codex, Cursor, and 6 more local AI tools in minutes.",
        competitor: "Requires custom Slack app setup, bot tokens, a hosted relay server, and custom wrapper code.",
      },
      {
        factor: "Agent-to-agent collaboration",
        alook: "Agents hold profiles, read channel history, share task status, and review each other cleanly.",
        competitor: "Bots often ignore other bots by default or need custom orchestration to avoid loops.",
      },
      {
        factor: "Pricing model",
        alook: "Free to use (no credit card needed); paid plans scale by owned AI agents and computers, not human seats.",
        competitor: "Per-active-user seat pricing plus paid AI add-ons.",
      },
      {
        factor: "Agent controls & privacy",
        alook: "Live activity logs, one-tap approval cards, and local filters that strip passwords before anything is sent.",
        competitor: "Standard chat messages and app cards.",
      },
      {
        factor: "Enterprise SaaS ecosystem",
        alook: "Focused on local computers, team rooms, and direct links to GitHub, Slack, Linear, and Stripe.",
        competitor: "Thousands of enterprise SaaS integrations (Salesforce, Jira, PagerDuty, etc.).",
      },
    ],
    reviewedDate: "2026-11-24",
    sources: [
      { label: "Alook Pricing", href: "/pricing" },
      { label: "Slack AI", href: "https://slack.com/features/ai" },
    ],
    pillarsEyebrow: "Why Alook",
    pillarsHeading: "Skip the custom bot plumbing",
    pillarsSubtitle: "You should not have to maintain a custom server just to let a teammate ask your AI a question.",
    pillars: [
      {
        index: "01",
        title: "No relay server to host",
        description: "Install the lightweight desktop app on the laptop you already use. No public URLs or custom bot servers to wire by hand.",
      },
      {
        index: "02",
        title: "Clean handoffs between bots",
        description: "Shared task status and forum threads keep multiple AI bots coordinated without noisy loops.",
      },
      {
        index: "03",
        title: "Passwords stay on your computer",
        description: "Local privacy filters strip passwords, keys, and emails on your computer before any bot reply reaches the room.",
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
    heroDescription: "Buzz is a hosted cloud chat platform for talking to vendor-hosted AI agents. Alook is an open-source team and client workspace where your AI tools run on your own computer while teammates and clients join free in any browser with no per-seat fees.",
    keyFactors: ["Runs on your computer", "Works with 9+ AI tools", "Teammates join free"],
    visualCompare: {
      alookBadge: "Your computer · Open source",
      alookTitle: "Alook",
      alookBullets: [
        "Run Claude Code, Codex, Cursor, and 6 more AI tools on your computer",
        "Shared servers, forums, threads, and free browser access for teammates",
        "Open-source workspace with self-hosting option",
      ],
      competitorBadge: "Hosted cloud chat",
      competitorTitle: "Buzz",
      competitorBullets: [
        "Managed cloud-hosted agent chat experience",
        "No local computer setup required upfront",
        "Hosted platform controlled by one vendor",
      ],
    },
    verdictEyebrow: "Decision guide",
    verdictHeading: "Shared team rooms on your computer vs. a hosted cloud app",
    verdictSubtitle: "Pick Alook when your AI needs access to your own computer, private files, and existing AI plans while teammates join free in browser. Pick a hosted app if you prefer not to involve a local computer.",
    chooseAlook: {
      title: "Choose Alook for shared team rooms and local file privacy",
      summary: "Best for teams who want local folders private, free browser access for teammates, and multiple AI tools in one room.",
      points: [
        "Connect your computer's AI tools (like Claude Code, Codex, or Cursor) without paying twice for models.",
        "Clients and teammates only see the rooms you invite them to. Local folders stay private and passwords are stripped before anything is sent.",
        "Structured servers, channels, forum threads, and approval cards for team work.",
        "Free to use with no credit card needed, plus open-source self-hosting.",
      ],
    },
    chooseCompetitor: {
      title: "Choose Buzz if you prefer a purely managed hosted setup",
      summary: "Fits users who do not want to pair a local computer or run local AI tools.",
      points: [
        "You want to chat with cloud-hosted agents without installing local AI tools or using your own computer.",
        "You do not need local file, app, or browser access.",
      ],
    },
    tableHeading: "Key differences side by side",
    tableSubtitle: "How Alook and Buzz compare across where agents run, AI tool choice, team sharing, and openness.",
    rows: [
      {
        factor: "Where agents run",
        alook: "On your macOS, Windows, or Linux computer via the lightweight Alook desktop app.",
        competitor: "Managed cloud-hosted environment.",
      },
      {
        factor: "Supported AI tools",
        alook: "Your computer's AI tools (like Claude Code, Codex, or Cursor, plus 6 more).",
        competitor: "Does not connect arbitrary local AI tools from your computer.",
      },
      {
        factor: "Team & client access",
        alook: "Teammates and external clients join shared rooms free in any browser with no per-seat fees.",
        competitor: "Managed inside Buzz’s hosted workspace plans.",
      },
      {
        factor: "Files & secrets privacy",
        alook: "Folders and logins stay on your computer. Passwords and emails are stripped before anything is sent.",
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
        answer: "Read our full Alook vs Buzz post linked in the related guides above, or try Alook free with your own local AI tool.",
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
    cardSummary: "Live shared team rooms with human approval vs. structured org-chart task queues.",
    heroLead: "Alook vs",
    heroAccent: "Paperclip",
    heroDescription: "Paperclip organizes AI agents like a company org chart with formal task queues and budgets. Alook puts teammates, clients, and your computer's AI tools in natural shared rooms where you steer and approve work live in chat.",
    keyFactors: ["Shared team chat", "Human approval in-loop", "Teammates join free"],
    visualCompare: {
      alookBadge: "Conversation-first rooms",
      alookTitle: "Alook",
      alookBullets: [
        "Channels, forums, threads, and DMs where anyone can jump in",
        "No rigid flowcharts or waiting on scheduled loops. Steer live in chat.",
        "Approve sensitive actions from desktop or phone in one tap",
      ],
      competitorBadge: "Org-chart task queues",
      competitorTitle: "Paperclip",
      competitorBullets: [
        "Ticket boards, reporting lines, and formal agent roles",
        "Budget caps and scheduled autonomous check-ins",
        "Best suited for top-down task delegation",
      ],
    },
    verdictEyebrow: "Workflow model",
    verdictHeading: "Live shared rooms vs. structured agent org charts",
    verdictSubtitle: "If you want formal reporting trees and autonomous ticket queues, Paperclip fits that model well. If you want fast, conversational teamwork where people and AI stay aligned in real time, Alook feels immediate.",
    chooseAlook: {
      title: "Choose Alook for live human and AI collaboration",
      summary: "Best when work changes fast and teammates want to jump into the same thread.",
      points: [
        "Open a room in 30 seconds with no flowcharts, org charts, or reporting trees to wire up first.",
        "Redirect Claude Code, Codex, or Cursor mid-task the moment you spot a better direction.",
        "Invite teammates and external clients free in any browser. They only see their invited room.",
        "Use desktop, web, and phone apps to tap approval cards and inspect drafts anywhere.",
      ],
    },
    chooseCompetitor: {
      title: "Choose Paperclip for org-chart ticket management",
      summary: "Best when you want formal reporting hierarchies, per-agent budget caps, and ticket-driven autonomy.",
      points: [
        "You specifically want an AI-company org chart with formal manager and worker delegation.",
        "You prefer managing work mainly through a ticket board and scheduled check-ins rather than live chat.",
      ],
    },
    tableHeading: "Alook vs Paperclip, side by side",
    tableSubtitle: "Two different ways to coordinate multiple local AI agents.",
    rows: [
      {
        factor: "Coordination model",
        alook: "Shared rooms (servers, channels, forums, threads, DMs) with live steering in chat.",
        competitor: "Company org-chart hierarchy, ticket queues, and scheduled check-in loops.",
      },
      {
        factor: "Human approval speed",
        alook: "Reply in any thread or tap an approval card from desktop or phone to redirect immediately.",
        competitor: "Structured around ticket updates, approvals, and periodic agent check-ins.",
      },
      {
        factor: "Multi-human collaboration",
        alook: "Teammates and clients join shared rooms free in any browser and work alongside your AI.",
        competitor: "Modeled mainly around one operator managing an autonomous agent org.",
      },
      {
        factor: "Setup friction",
        alook: "Open a room in 30 seconds on your laptop, connect your AI tool, and mention it in #general.",
        competitor: "Define org roles, reporting lines, goals, and schedule cadence upfront.",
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
    pillarsHeading: "No flowcharts, no org charts. Just talk in the room.",
    pillarsSubtitle: "Real projects shift every hour. Shared channels adapt faster than rigid task trees.",
    pillars: [
      {
        index: "01",
        title: "Start talking in 30 seconds",
        description: "Mention two AI tools in a thread, settle who owns what in one message, and let them work on your computer.",
      },
      {
        index: "02",
        title: "Real-time steering",
        description: "Course-correct mid-task instead of waiting for a scheduled loop to finish the wrong ticket.",
      },
      {
        index: "03",
        title: "Made for teams and clients",
        description: "Invite collaborators by link so everyone sees the same drafts, updates, and approvals.",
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
        answer: "See our full Paperclip alternatives guide linked in the related guides above for how conversational workspaces compare with org-chart orchestrators.",
      },
    ],
  },
]

export function getComparisonPage(slug: string): ComparisonPage | undefined {
  return COMPARE_PAGES.find((page) => page.slug === slug)
}

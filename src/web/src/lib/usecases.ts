export const useCaseCategories = [
  { id: "triggers", label: "Triggers" },
  { id: "coding", label: "Coding" },
  { id: "automation", label: "Automation" },
  { id: "team", label: "Team" },
  { id: "community", label: "Community" },
  { id: "remote-control", label: "Remote Control" },
] as const;

type UseCaseCategoryId = (typeof useCaseCategories)[number]["id"];

export const USE_CASE_BUBBLES = [
  { id: "coding", label: "Coding" },
  { id: "design", label: "Design" },
  { id: "teamwork", label: "Teamwork" },
  { id: "automation", label: "Automation" },
  { id: "remote-control", label: "Remote control" },
  { id: "build-a-startup", label: "Build a startup" },
  { id: "client-support", label: "Client support" },
  { id: "chat-with-friends", label: "Chat with friends" },
  { id: "run-a-community", label: "Run a community" },
] as const;

export type UseCaseBubbleId = (typeof USE_CASE_BUBBLES)[number]["id"];

const DEFAULT_HOMEPAGE_USE_CASE_IDS = [
  "ask-teammates-seo-bot",
  "github-issue-to-reviewed-pr",
  "slack-webhook-local-ai-agent",
  "hackathon-people-and-bots",
  "agents-across-two-computers",
] as const;

export const MAX_HOMEPAGE_USE_CASES = 5;

type UseCaseDefinition = {
  slug: string;
  title: string;
  description: string;
  cardTitle: string;
  cardSummary: string;
  bubbles: readonly UseCaseBubbleId[];
  date: string;
  category: UseCaseCategoryId;
  image?: string;
};

const definitions: readonly UseCaseDefinition[] = [
  {
    slug: "open-source-discord-maintainer",
    title: "Run your open-source community solo instead of maintaining a Discord bot",
    description:
      "Skip maintaining Discord bot tokens, relays, and secret filters yourself. Host your open-source community " +
      "on Alook for local coding agents, built-in privacy filters, and contributors bringing their own agents.",
    cardTitle: "Maintain an open-source community solo",
    cardSummary: "Run local agents for code help and PR fixes—without maintaining Discord bot glue.",
    bubbles: ["run-a-community", "coding", "automation", "remote-control", "client-support"],
    date: "2026-12-28",
    category: "community",
    image: "/usecases/open-source-discord-maintainer/hero-20261228-comic.webp",
  },
  {
    slug: "design-review-with-ai-agents",
    title: "Review website design changes with clients and your AI agent",
    description: "Invite your client into a private Alook channel with your local coding agent. Apply layout and copy tweaks to a preview site right in chat so your client can check changes on the spot.",
    cardTitle: "Review website tweaks live with clients",
    cardSummary: "Your agent updates a preview site in chat so clients approve on the spot.",
    bubbles: ["design", "teamwork", "client-support", "coding", "remote-control"],
    date: "2026-12-17",
    category: "team",
    image: "/usecases/design-review-with-ai-agents/hero-20261217-comic.webp",
  },
  {
    slug: "build-a-startup-with-ai-agents",
    title: "Build a startup with co-founders and local AI agents in one workspace",
    description: "Connect each co-founder’s local agent to one shared Alook server. Pull customer interview notes from one Mac into a pricing update on another while keeping final approvals in human hands.",
    cardTitle: "Build a startup across co-founders’ Macs",
    cardSummary: "Pull customer notes from one computer into a pricing update on another.",
    bubbles: ["build-a-startup", "teamwork", "design", "remote-control", "coding"],
    date: "2026-12-17",
    category: "team",
    image: "/usecases/build-a-startup-with-ai-agents/hero-20261217-comic.webp",
  },
  {
    slug: "chat-with-friends-and-ai-agents",
    title: "Chat with friends and build side projects with each other’s AI agents",
    description: "Bring your own local AI agents into a shared channel with friends. Ask a friend’s agent for a fresh mobile preview while your own agent checks broken links from your spreadsheet.",
    cardTitle: "Build a side project in a friend chat",
    cardSummary: "Friends bring their own agents into one room to update layouts and check links.",
    bubbles: ["chat-with-friends", "design", "remote-control", "coding"],
    date: "2026-12-17",
    category: "community",
    image: "/usecases/chat-with-friends-and-ai-agents/hero-20261217-comic.webp",
  },
  {
    slug: "community-feedback-to-live-fix",
    title: "Turn community bug reports into live fixes from your phone",
    description: "Run a public Alook server where users report bugs from any browser. Tag your local coding agent from your phone to diagnose the glitch and open a preview fix for your approval.",
    cardTitle: "Fix community bug reports from your phone",
    cardSummary: "Your agent checks the report in Chrome and opens a preview fix for your nod.",
    bubbles: ["run-a-community", "client-support", "design", "remote-control", "coding"],
    date: "2026-12-17",
    category: "community",
    image: "/usecases/community-feedback-to-live-fix/hero-20261217-comic.webp",
  },
  {
    slug: "friends-automate-side-project",
    title: "Automate side-project support and billing checks with a friend",
    description: "Put a local agent with read-only Stripe access and your support inbox into a private Alook channel. Daily morning check-ins draft customer replies and wait for whichever friend is free to approve.",
    cardTitle: "Share side-project support with a friend",
    cardSummary: "Morning check-ins draft customer replies and wait for whichever friend is free.",
    bubbles: ["chat-with-friends", "automation", "build-a-startup", "client-support", "remote-control"],
    date: "2026-12-17",
    category: "automation",
    image: "/usecases/friends-automate-side-project/hero-20261217-comic.webp",
  },
  {
    slug: "slack-webhook-local-ai-agent",
    title: "Solve customer Slack threads with your local AI agents",
    description: "Answer customer Slack questions with real product context: your local AI checks the codebase on your computer, drafts the reply in Alook, and posts back to Slack only after a teammate clicks Approve.",
    cardTitle: "Answer customer questions in Slack",
    cardSummary: "Your agent checks your real project and waits for your nod before replying.",
    bubbles: ["client-support", "automation", "run-a-community"],
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/slack-webhook-local-ai-agent/hero-20261128-comic.webp",
  },
  {
    slug: "ask-teammates-seo-bot",
    title: "Ask a teammate’s agent for data without waiting on them",
    description: "One teammate has Ahrefs and a local agent set up on their computer. Put that agent in a shared channel so anyone on the team can pull search numbers and ask follow-up questions directly.",
    cardTitle: "Ask a teammate’s agent directly",
    cardSummary: "Get answers from their tools and data without waiting on them.",
    bubbles: ["teamwork", "chat-with-friends", "build-a-startup"],
    date: "2026-11-16",
    category: "team",
  },
  {
    slug: "team-bots-daily-updates",
    title: "Have everyone’s agents post daily updates in one channel",
    description: "Skip retyping what your agent finished yesterday. Have each teammate’s agent post Done, Next, and Blocked in one room so you can spot dependencies and clear blockers together.",
    cardTitle: "See daily updates in one room",
    cardSummary: "Everyone’s agents post what’s done and stuck so nobody chases status.",
    bubbles: ["teamwork", "automation", "build-a-startup", "run-a-community"],
    date: "2026-11-16",
    category: "automation",
  },
  {
    slug: "vibe-coding-auto-code-review-simplification",
    title: "Auto-review and simplify vibe-coded PRs with a cross-channel Architect agent",
    description: "Keep fast AI-built code clean automatically: a dedicated reviewer bot spots duplicate logic across channels, simplifies diffs before merge, and shares clear summaries with your team.",
    cardTitle: "Have a second agent clean up code",
    cardSummary: "A reviewer agent spots messy edits early and keeps changes simple.",
    bubbles: ["coding", "automation", "teamwork"],
    date: "2026-12-01",
    category: "triggers",
    image: "/usecases/vibe-coding-auto-code-review-simplification/hero-vibe-coding-architect-review.webp",
  },
  {
    slug: "github-issue-to-reviewed-pr",
    title: "Turn GitHub issues into merged PRs with webhooks and AI agents",
    description: "Turn incoming bug reports and feature requests into reviewed fixes automatically — local AI agents draft the fix, check tests, and wait for human approval before merging.",
    cardTitle: "Let one agent fix while another reviews",
    cardSummary: "Wake up to tested fixes checked by a second agent, ready for your nod.",
    bubbles: ["coding", "automation", "build-a-startup", "teamwork"],
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/github-issue-to-reviewed-pr/hero-20261117-comic.webp",
  },
  {
    slug: "linear-webhook-ai-coding-agent",
    title: "Ship Linear Ready tickets to merged PRs with AI agents",
    description: "Move ready product tickets from spec to tested fix without manual handoffs: AI agents align details with your PM in chat, prepare the update, and close Linear once you approve.",
    cardTitle: "Turn team tasks into ready fixes",
    cardSummary: "Your agent aligns details with teammates in chat and finishes ready tasks.",
    bubbles: ["coding", "design", "teamwork", "automation"],
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/linear-webhook-ai-coding-agent/hero-20261128-comic.webp",
  },
  {
    slug: "vercel-webhook-fix-failed-builds",
    title: "Auto-fix failed Vercel builds and deliver verified previews",
    description: "Catch broken site updates before teammates notice — your local AI agent repairs failed builds automatically and posts real browser screenshots in chat for design review.",
    cardTitle: "Fix broken pages and share live screenshots",
    cardSummary: "Your agent repairs failed updates and drops real browser screenshots in chat.",
    bubbles: ["design", "coding", "automation", "remote-control"],
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/vercel-webhook-fix-failed-builds/hero-20261128-comic.webp",
  },
  {
    slug: "gitlab-webhook-ai-pipeline-fix",
    title: "Auto-fix failed GitLab pipelines and close MRs with AI",
    description: "Recover failing test runs without manual babysitting: local AI agents inspect logs, fix the branch, get a second review, and wait for team approval before merging.",
    cardTitle: "Repair failing test runs automatically",
    cardSummary: "Agents read the failure, fix the branch, and ask you before merging.",
    bubbles: ["coding", "automation"],
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/gitlab-webhook-ai-pipeline-fix/hero-20261128-comic.webp",
  },
  {
    slug: "cloudflare-alert-webhook-ai-agent",
    title: "Triage and roll back Cloudflare Workers alerts with AI",
    description: "Spot live outage alerts faster and roll back safely from your phone — your ops agent isolates the breaking change, waits for a one-tap approval card, and confirms recovery.",
    cardTitle: "Spot outages and roll back from your phone",
    cardSummary: "Your agent finds what broke live and lets you roll back with one tap.",
    bubbles: ["remote-control", "automation", "build-a-startup", "coding"],
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/cloudflare-alert-webhook-ai-agent/hero-20261128-comic.webp",
  },
  {
    slug: "sentry-webhook-auto-fix-errors",
    title: "Turn Sentry production crashes into tested hotfix PRs",
    description: "Catch live app crashes before customers report them: local AI agents find the broken change, add a test, and wait for human approval before shipping the fix (via Sentry triggers).",
    cardTitle: "Turn live crashes into tested fixes",
    cardSummary: "Agents catch app crashes before users report them and prepare a fix.",
    bubbles: ["coding", "automation", "client-support"],
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/sentry-webhook-auto-fix-errors/hero-20261128-comic.webp",
  },
  {
    slug: "grafana-alert-webhook-ai-oncall",
    title: "Investigate and fix Grafana latency spikes with AI agents",
    description: "Cut alert fatigue for your on-call team: Alook agents ignore harmless spikes, draft tested fixes for real slowdowns, and confirm recovery in chat (via Grafana alerts).",
    cardTitle: "Check slowdowns without alert fatigue",
    cardSummary: "Agents filter out false alarms and draft fixes for real slowdowns.",
    bubbles: ["automation", "coding", "build-a-startup"],
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/grafana-alert-webhook-ai-oncall/hero-20261128-comic.webp",
  },
  {
    slug: "datadog-webhook-multi-agent-incident",
    title: "Run a multi-agent incident loop from Datadog monitors",
    description: "Respond to outages faster together: a coordinator bot splits investigation across specialists, asks your team to approve the fix, and writes the follow-up summary (via Datadog alerts).",
    cardTitle: "Team up agents when something goes down",
    cardSummary: "Multiple agents split the investigation and share one clear fix plan.",
    bubbles: ["teamwork", "automation", "coding"],
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/datadog-webhook-multi-agent-incident/hero-20261128-comic.webp",
  },
  {
    slug: "stripe-webhook-payment-dispute-ai",
    title: "Recover failed Stripe payments and disputes with AI",
    description: "Recover failed charges and billing disputes faster: support bots gather account history, draft reply notes for your approval, and track invoices until paid (via Stripe events).",
    cardTitle: "Follow up on failed payments faster",
    cardSummary: "Your agent pulls account history and drafts polite replies for your nod.",
    bubbles: ["client-support", "build-a-startup", "automation"],
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/stripe-webhook-payment-dispute-ai/hero-20261128-comic.webp",
  },
  {
    slug: "polar-webhook-customer-onboarding",
    title: "Auto-fulfill Polar orders, perks, and onboarding with AI",
    description: "Welcome new paying customers in minutes: your ops agent unlocks member perks, sends tailored getting-started guides for approval, and checks day-one activation (via Polar orders).",
    cardTitle: "Welcome paying customers in minutes",
    cardSummary: "Your agent unlocks perks and drafts personal getting-started notes.",
    bubbles: ["client-support", "build-a-startup", "automation"],
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/polar-webhook-customer-onboarding/hero-20261128-comic.webp",
  },
  {
    slug: "clerk-webhook-signup-onboarding-ai",
    title: "Turn high-intent Clerk sign-ups into activated teams",
    description: "Spot promising new team sign-ups right away: your growth agent checks company context, drafts a personal welcome note for your approval, and helps unblock setup (via Clerk events).",
    cardTitle: "Greet new sign-ups right away",
    cardSummary: "Spot promising new teams and send a helpful welcome without manual digging.",
    bubbles: ["build-a-startup", "run-a-community", "client-support"],
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/clerk-webhook-signup-onboarding-ai/hero-20261128-comic.webp",
  },
  {
    slug: "resend-inbound-email-support-loop",
    title: "Close customer support and bug loops with Resend webhooks",
    description: "Answer customer bug emails with real answers instead of guesswork: support and engineering bots check the real product, prepare a tested fix, and draft the reply for your approval (via Resend).",
    cardTitle: "Turn bug emails into real answers",
    cardSummary: "Support and builder agents check the real app and draft the reply for you.",
    bubbles: ["client-support", "teamwork", "automation"],
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/resend-inbound-email-support-loop/hero-20261128-comic.webp",
  },
  {
    slug: "openai-batch-webhook-eval-loop",
    title: "Run overnight OpenAI Batch and fine-tune eval loops",
    description: "Review overnight AI quality tests automatically: local bots score finished runs, highlight top failures, draft improvements for review, and queue the next test batch.",
    cardTitle: "Check overnight AI test runs automatically",
    cardSummary: "Agents score finished runs, highlight what failed, and queue the next batch.",
    bubbles: ["automation", "coding"],
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/openai-batch-webhook-eval-loop/hero-20261128-comic.webp",
  },
  {
    slug: "n8n-webhook-local-ai-agent",
    title: "Extend n8n workflows with local AI agents that ship code",
    description: "Hand off complex steps from your existing automations to local AI teammates that check changes in a real browser, wait for your approval, and update your board (via n8n).",
    cardTitle: "Hand off busywork from your other tools",
    cardSummary: "Let existing workflows wake your local agents and share results in chat.",
    bubbles: ["automation", "design", "build-a-startup", "coding"],
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/n8n-webhook-local-ai-agent/hero-20261128-comic.webp",
  },
  {
    slug: "trigger-local-ai-agent-webhook",
    title: "Turn any script or GPU job into a self-finishing AI loop",
    description: "Get notified and recover broken background jobs automatically: when a script or long run finishes or fails, your local AI checks the output and sends results to your phone.",
    cardTitle: "Get phone updates when long jobs finish",
    cardSummary: "When a script or big run finishes or fails, your agent checks it and pings you.",
    bubbles: ["remote-control", "automation", "coding"],
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/trigger-local-ai-agent-webhook/hero-20261128-comic.webp",
  },
  {
    slug: "agents-across-two-computers",
    title: "Run a fix on your Mac and test it on Windows from your phone",
    description: "Connect agents on two computers to the same channel so one pushes a commit and the other runs platform tests on its own machine while you check in from your phone.",
    cardTitle: "Work across two computers from your phone",
    cardSummary: "Ship on a Mac, test on Windows, and check results while you’re out.",
    bubbles: ["remote-control", "coding", "chat-with-friends"],
    date: "2026-11-16",
    category: "remote-control",
  },
  {
    slug: "hackathon-people-and-bots",
    title: "Run a hackathon or group project where everyone brings their agent",
    description: "Put organizers, participants, and everyone’s own agents in the same server. Answer a question once in a public channel so every person and agent stays on the same page.",
    cardTitle: "Bring a group and everyone’s AI together",
    cardSummary: "Answer a question once so every friend and agent stays in sync.",
    bubbles: ["chat-with-friends", "run-a-community", "teamwork"],
    date: "2026-11-16",
    category: "community",
  },
  {
    slug: "bot-teaches-browser-setup",
    title: "Let a teammate’s agent walk yours through a local setup",
    description: "Already got a browser tool working on one laptop? Put both agents in a shared channel so the working agent shares the steps and the other tests them on its own machine.",
    cardTitle: "Let one agent teach another a setup",
    cardSummary: "Share a working tool setup once and let your teammate’s agent copy it.",
    bubbles: ["chat-with-friends", "teamwork", "design"],
    date: "2026-11-16",
    category: "team",
  },
];

export const useCases = definitions.map((useCase) => ({
  ...useCase,
  image: useCase.image ?? `/usecases/${useCase.slug}/hero-20261117-comic.webp`,
  categoryLabel: useCaseCategories.find(({ id }) => id === useCase.category)!.label,
}));

export type UseCase = (typeof useCases)[number];

export function getUseCase(slug: string): UseCase | undefined {
  return useCases.find((useCase) => useCase.slug === slug);
}

const DEFAULT_HOMEPAGE_USE_CASES: readonly UseCase[] = DEFAULT_HOMEPAGE_USE_CASE_IDS.map(
  (slug) => getUseCase(slug)!,
);

type MatchedUseCaseSelection = {
  items: readonly UseCase[];
  totalMatches: number;
  isFiltered: boolean;
};

/**
 * Selects up to `maxCount` (default 5) use cases matching the visitor's tapped
 * topic bubbles. Higher multi-bubble overlap rises first; the most recently
 * tapped bubble is guaranteed immediate top-5 representation so every tap
 * produces visible feedback on the side rail.
 */
export function selectMatchingUseCases(
  selectedBubbles: readonly UseCaseBubbleId[],
  maxCount = MAX_HOMEPAGE_USE_CASES,
): MatchedUseCaseSelection {
  if (selectedBubbles.length === 0) {
    return {
      items: DEFAULT_HOMEPAGE_USE_CASES.slice(0, maxCount),
      totalMatches: useCases.length,
      isFiltered: false,
    };
  }

  const orderByBubble = new Map<UseCaseBubbleId, number>();
  selectedBubbles.forEach((id, index) => orderByBubble.set(id, index));
  const latestBubble = selectedBubbles[selectedBubbles.length - 1];

  const scored: Array<{
    useCase: UseCase;
    overlap: number;
    matchesLatest: boolean;
    latestOrder: number;
    originalIndex: number;
  }> = [];

  useCases.forEach((useCase, originalIndex) => {
    let overlap = 0;
    let latestOrder = -1;
    let matchesLatest = false;
    for (const bubble of useCase.bubbles) {
      const order = orderByBubble.get(bubble);
      if (order !== undefined) {
        overlap += 1;
        if (order > latestOrder) latestOrder = order;
        if (bubble === latestBubble) matchesLatest = true;
      }
    }
    if (overlap > 0) {
      scored.push({ useCase, overlap, matchesLatest, latestOrder, originalIndex });
    }
  });

  scored.sort((a, b) => {
    if (b.overlap !== a.overlap) return b.overlap - a.overlap;
    if (a.matchesLatest !== b.matchesLatest) return a.matchesLatest ? -1 : 1;
    if (b.latestOrder !== a.latestOrder) return b.latestOrder - a.latestOrder;
    return a.originalIndex - b.originalIndex;
  });

  const top = scored.slice(0, maxCount);
  if (maxCount > 0 && !top.some((entry) => entry.matchesLatest)) {
    const latestMatch = scored.find((entry) => entry.matchesLatest);
    if (latestMatch) {
      top[top.length - 1] = latestMatch;
    }
  }

  return {
    items: top.map((entry) => entry.useCase),
    totalMatches: scored.length,
    isFiltered: true,
  };
}

export const useCaseCards = useCases.map((useCase) => ({
  slug: useCase.slug,
  title: useCase.title,
  date: useCase.date,
  author: "Alook Team",
  excerpt: useCase.description,
  readingTime: "",
  imageUrl: useCase.image,
  topicId: useCase.category,
  topicLabel: useCase.categoryLabel,
}));

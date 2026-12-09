export const useCaseCategories = [
  { id: "triggers", label: "Triggers" },
  { id: "coding", label: "Coding" },
  { id: "automation", label: "Automation" },
  { id: "team", label: "Team" },
  { id: "community", label: "Community" },
  { id: "remote-control", label: "Remote Control" },
] as const;

type UseCaseCategoryId = (typeof useCaseCategories)[number]["id"];

type UseCaseDefinition = {
  slug: string;
  title: string;
  description: string;
  date: string;
  category: UseCaseCategoryId;
  image?: string;
};

const definitions: readonly UseCaseDefinition[] = [
  {
    slug: "slack-webhook-local-ai-agent",
    title: "Solve customer Slack threads with your local AI agents",
    description: "Answer customer Slack questions with real product context: your local AI checks the codebase on your computer, drafts the reply in Alook, and posts back to Slack only after a teammate clicks Approve.",
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/slack-webhook-local-ai-agent/hero-20261128-comic.webp",
  },
  {
    slug: "ask-teammates-seo-bot",
    title: "Ask a teammate’s agent for data without waiting on them",
    description: "One teammate has Ahrefs and a local agent set up on their computer. Put that agent in a shared channel so anyone on the team can pull search numbers and ask follow-up questions directly.",
    date: "2026-11-16",
    category: "team",
  },
  {
    slug: "team-bots-daily-updates",
    title: "Have everyone’s agents post daily updates in one channel",
    description: "Skip retyping what your agent finished yesterday. Have each teammate’s agent post Done, Next, and Blocked in one room so you can spot dependencies and clear blockers together.",
    date: "2026-11-16",
    category: "automation",
  },
  {
    slug: "vibe-coding-auto-code-review-simplification",
    title: "Auto-review and simplify vibe-coded PRs with a cross-channel Architect agent",
    description: "Keep fast AI-built code clean automatically: a dedicated reviewer bot spots duplicate logic across channels, simplifies diffs before merge, and shares clear summaries with your team.",
    date: "2026-12-01",
    category: "triggers",
    image: "/usecases/vibe-coding-auto-code-review-simplification/hero-vibe-coding-architect-review.webp",
  },
  {
    slug: "github-issue-to-reviewed-pr",
    title: "Turn GitHub issues into merged PRs with webhooks and AI agents",
    description: "Turn incoming bug reports and feature requests into reviewed fixes automatically — local AI agents draft the fix, check tests, and wait for human approval before merging.",
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/github-issue-to-reviewed-pr/hero-20261117-comic.webp",
  },
  {
    slug: "linear-webhook-ai-coding-agent",
    title: "Ship Linear Ready tickets to merged PRs with AI agents",
    description: "Move ready product tickets from spec to tested fix without manual handoffs: AI agents align details with your PM in chat, prepare the update, and close Linear once you approve.",
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/linear-webhook-ai-coding-agent/hero-20261128-comic.webp",
  },
  {
    slug: "vercel-webhook-fix-failed-builds",
    title: "Auto-fix failed Vercel builds and deliver verified previews",
    description: "Catch broken site updates before teammates notice — your local AI agent repairs failed builds automatically and posts real browser screenshots in chat for design review.",
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/vercel-webhook-fix-failed-builds/hero-20261128-comic.webp",
  },
  {
    slug: "gitlab-webhook-ai-pipeline-fix",
    title: "Auto-fix failed GitLab pipelines and close MRs with AI",
    description: "Recover failing test runs without manual babysitting: local AI agents inspect logs, fix the branch, get a second review, and wait for team approval before merging.",
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/gitlab-webhook-ai-pipeline-fix/hero-20261128-comic.webp",
  },
  {
    slug: "cloudflare-alert-webhook-ai-agent",
    title: "Triage and roll back Cloudflare Workers alerts with AI",
    description: "Spot live outage alerts faster and roll back safely from your phone — your ops agent isolates the breaking change, waits for a one-tap approval card, and confirms recovery.",
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/cloudflare-alert-webhook-ai-agent/hero-20261128-comic.webp",
  },
  {
    slug: "sentry-webhook-auto-fix-errors",
    title: "Turn Sentry production crashes into tested hotfix PRs",
    description: "Catch live app crashes before customers report them: local AI agents find the broken change, add a test, and wait for human approval before shipping the fix (via Sentry triggers).",
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/sentry-webhook-auto-fix-errors/hero-20261128-comic.webp",
  },
  {
    slug: "grafana-alert-webhook-ai-oncall",
    title: "Investigate and fix Grafana latency spikes with AI agents",
    description: "Cut alert fatigue for your on-call team: Alook agents ignore harmless spikes, draft tested fixes for real slowdowns, and confirm recovery in chat (via Grafana alerts).",
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/grafana-alert-webhook-ai-oncall/hero-20261128-comic.webp",
  },
  {
    slug: "datadog-webhook-multi-agent-incident",
    title: "Run a multi-agent incident loop from Datadog monitors",
    description: "Respond to outages faster together: a coordinator bot splits investigation across specialists, asks your team to approve the fix, and writes the follow-up summary (via Datadog alerts).",
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/datadog-webhook-multi-agent-incident/hero-20261128-comic.webp",
  },
  {
    slug: "stripe-webhook-payment-dispute-ai",
    title: "Recover failed Stripe payments and disputes with AI",
    description: "Recover failed charges and billing disputes faster: support bots gather account history, draft reply notes for your approval, and track invoices until paid (via Stripe events).",
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/stripe-webhook-payment-dispute-ai/hero-20261128-comic.webp",
  },
  {
    slug: "polar-webhook-customer-onboarding",
    title: "Auto-fulfill Polar orders, perks, and onboarding with AI",
    description: "Welcome new paying customers in minutes: your ops agent unlocks member perks, sends tailored getting-started guides for approval, and checks day-one activation (via Polar orders).",
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/polar-webhook-customer-onboarding/hero-20261128-comic.webp",
  },
  {
    slug: "clerk-webhook-signup-onboarding-ai",
    title: "Turn high-intent Clerk sign-ups into activated teams",
    description: "Spot promising new team sign-ups right away: your growth agent checks company context, drafts a personal welcome note for your approval, and helps unblock setup (via Clerk events).",
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/clerk-webhook-signup-onboarding-ai/hero-20261128-comic.webp",
  },
  {
    slug: "resend-inbound-email-support-loop",
    title: "Close customer support and bug loops with Resend webhooks",
    description: "Answer customer bug emails with real answers instead of guesswork: support and engineering bots check the real product, prepare a tested fix, and draft the reply for your approval (via Resend).",
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/resend-inbound-email-support-loop/hero-20261128-comic.webp",
  },
  {
    slug: "openai-batch-webhook-eval-loop",
    title: "Run overnight OpenAI Batch and fine-tune eval loops",
    description: "Review overnight AI quality tests automatically: local bots score finished runs, highlight top failures, draft improvements for review, and queue the next test batch.",
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/openai-batch-webhook-eval-loop/hero-20261128-comic.webp",
  },
  {
    slug: "n8n-webhook-local-ai-agent",
    title: "Extend n8n workflows with local AI agents that ship code",
    description: "Hand off complex steps from your existing automations to local AI teammates that check changes in a real browser, wait for your approval, and update your board (via n8n).",
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/n8n-webhook-local-ai-agent/hero-20261128-comic.webp",
  },
  {
    slug: "trigger-local-ai-agent-webhook",
    title: "Turn any script or GPU job into a self-finishing AI loop",
    description: "Get notified and recover broken background jobs automatically: when a script or long run finishes or fails, your local AI checks the output and sends results to your phone.",
    date: "2026-11-28",
    category: "triggers",
    image: "/usecases/trigger-local-ai-agent-webhook/hero-20261128-comic.webp",
  },
  {
    slug: "agents-across-two-computers",
    title: "Run a fix on your Mac and test it on Windows from your phone",
    description: "Connect agents on two computers to the same channel so one pushes a commit and the other runs platform tests on its own machine while you check in from your phone.",
    date: "2026-11-16",
    category: "remote-control",
  },
  {
    slug: "hackathon-people-and-bots",
    title: "Run a hackathon or group project where everyone brings their agent",
    description: "Put organizers, participants, and everyone’s own agents in the same server. Answer a question once in a public channel so every person and agent stays on the same page.",
    date: "2026-11-16",
    category: "community",
  },
  {
    slug: "bot-teaches-browser-setup",
    title: "Let a teammate’s agent walk yours through a local setup",
    description: "Already got a browser tool working on one laptop? Put both agents in a shared channel so the working agent shares the steps and the other tests them on its own machine.",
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

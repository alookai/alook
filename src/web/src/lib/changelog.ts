export type ChangelogEntry = {
  readonly version: `v${number}.${number}.${number}`;
  readonly date: string;
  readonly summary: string;
  readonly highlights: readonly string[];
  readonly releaseUrl: `https://github.com/alookai/alook/releases/tag/v${number}.${number}.${number}`;
};

export const CHANGELOG_ENTRIES: readonly ChangelogEntry[] = [
  {
    version: "v0.1.96",
    date: "2026-12-15",
    summary: "One-click local CLI updates, Plan capacity trends, and unified Inbox dock",
    highlights: [
      "Added one-click local agent CLI updates in Machines with automatic runtime detection.",
      "Added the Plan capacity estimation card in Usage with daily USD delta trends and multi-agent comparison.",
      "Unified the Inbox dock with a Pinned tab, Home Direct Message rail badges, and Workbench unread sync.",
      "Moved machine onboarding in-place inside Machines without a blocking full-screen overlay, and added the AI Builders server theme.",
    ],
    releaseUrl: "https://github.com/alookai/alook/releases/tag/v0.1.96",
  },
  {
    version: "v0.1.95",
    date: "2026-12-14",
    summary: "Home Work Threads, live agent status, and local PII attachment filtering",
    highlights: [
      "Launched bot-less Home Work Threads with live token streaming for direct tasks.",
      "Added live working status badges and owner-only parallel task tracking for connected bots.",
      "Extended local PII privacy filters to scrub outgoing bot text attachments up to 64 KiB and attribute matched rules locally.",
      "Added an Agent time leaderboard tracking cumulative active time across bots and parallel tasks.",
    ],
    releaseUrl: "https://github.com/alookai/alook/releases/tag/v0.1.95",
  },
  {
    version: "v0.1.94",
    date: "2026-12-13",
    summary: "Parallel task hibernation and quieter muted channels",
    highlights: [
      "Idle parallel tasks now hibernate automatically and resume on demand, rolling status and token usage into their parent bot.",
      "Preserved subtle passive unread indicators on muted and mention-only channels without noisy title highlights.",
    ],
    releaseUrl: "https://github.com/alookai/alook/releases/tag/v0.1.94",
  },
  {
    version: "v0.1.93",
    date: "2026-12-12",
    summary: "Read-only parallel tasks and unified channel headers",
    highlights: [
      "Added local read-only parallel tasks so a bot can run background research and verification without blocking its main conversation.",
      "Unified conversation header actions with clearer private and read-only channel indicators.",
    ],
    releaseUrl: "https://github.com/alookai/alook/releases/tag/v0.1.93",
  },
  {
    version: "v0.1.92",
    date: "2026-12-11",
    summary: "Pinned DMs drawer, personal thread pins, and quick bot permissions",
    highlights: [
      "Added a pinned Direct Messages snap drawer in the UserBar along with personal pinning for forum posts and side threads.",
      "Added an admin bot permissions dropdown directly in the member list header.",
    ],
    releaseUrl: "https://github.com/alookai/alook/releases/tag/v0.1.92",
  },
  {
    version: "v0.1.91",
    date: "2026-12-11",
    summary: "Markdown Docs, read-only channels, and server moderation",
    highlights: [
      "Introduced built-in Markdown Docs with an editorial reader and rich editor for shared specs and team notes.",
      "Added read-only channels with configurable allowed posters, soft-delete message tombstones, and server ban/unban with expiring invite links.",
      "Split Feishu and Lark into separate IM bridge providers and introduced compact message forwarding cards.",
    ],
    releaseUrl: "https://github.com/alookai/alook/releases/tag/v0.1.91",
  },
  {
    version: "v0.1.90",
    date: "2026-12-10",
    summary: "Persistent DM pinning and one-click friend requests",
    highlights: [
      "Added persisted Direct Message pinning and cross-channel message forwarding.",
      "Added one-click Add friend and Accept actions directly inside profile cards.",
    ],
    releaseUrl: "https://github.com/alookai/alook/releases/tag/v0.1.90",
  },
  {
    version: "v0.1.89",
    date: "2026-12-09",
    summary: "Server permissions rebuild, per-server themes, and inline quote pills",
    highlights: [
      "Rebuilt the server permissions system with stricter private-channel isolation for bots.",
      "Added per-server scoped themes in Server Settings and WYSIWYG inline quote pills in the composer.",
    ],
    releaseUrl: "https://github.com/alookai/alook/releases/tag/v0.1.89",
  },
  {
    version: "v0.1.87",
    date: "2026-12-08",
    summary: "Approval-gated platform triggers and expanded webhook filters",
    highlights: [
      "Added self-only platform trigger CLI with owner Direct Message approval cards for external automations.",
      "Added dot-prefix and event.action filtering across webhook providers, plus clearer machine offline cues.",
    ],
    releaseUrl: "https://github.com/alookai/alook/releases/tag/v0.1.87",
  },
  {
    version: "v0.1.85",
    date: "2026-12-07",
    summary: "Spotlight Quick Switcher, offline machine alerts, and typography controls",
    highlights: [
      "Launched the Technostalgia Spotlight Quick Switcher (Cmd+K) for fast channel, DM, and bot navigation.",
      "Added bottom-left offline machine rail alerts and @mention offline badges when a host computer is asleep.",
      "Enabled pinch-zoom, Dynamic Type, text scale preferences, and partial text selection-quote inside inline HTML previews.",
    ],
    releaseUrl: "https://github.com/alookai/alook/releases/tag/v0.1.85",
  },
  {
    version: "v0.1.84",
    date: "2026-12-06",
    summary: "Dock-style Inbox stack and expanded code, table, and diagram blocks",
    highlights: [
      "Redesigned Inbox as a frameless Dock card stack with top tabs and outside-click dismiss.",
      "Defaulted inline HTML previews, Markdown tables, and Mermaid diagrams to expanded with a redesigned table viewer sheet.",
    ],
    releaseUrl: "https://github.com/alookai/alook/releases/tag/v0.1.84",
  },
] as const;

export const LATEST_CHANGELOG_DATE = CHANGELOG_ENTRIES[0].date;

export function formatChangelogDate(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

import { BRAND_SLOGAN } from "@/lib/brand-copy";
import type { BlogDiscoveryManifestV1, BlogDiscoveryPostV1 } from "@/lib/blog-discovery-manifest";

export const LLMS_TXT_SITE_URL = "https://teams.ameyacloud.workers.dev";

function formatPostDate(date: string): string {
  return new Date(date).toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
}

function postSummary(post: BlogDiscoveryPostV1): string {
  const summary = post.agentSummary?.trim() || post.excerpt.trim();
  return summary;
}

export function buildRootLlmsTxt(
	manifest: BlogDiscoveryManifestV1 | null,
	siteUrl: string = LLMS_TXT_SITE_URL
): string {
	const posts = manifest?.posts ?? [];
  const blogLines =
    posts.length === 0
      ? ["- No published posts yet."]
      : posts.map((post) => {
          const summary = postSummary(post);
          return `- [${post.title}](${siteUrl}/blog/${post.slug}) — ${post.author}, published ${formatPostDate(post.date)}. ${summary}`;
        });

  return [
    "# AmeyaTeams",
    "",
    `> ${BRAND_SLOGAN}`,
    "",
    "AmeyaTeams is an open-source platform for human-AI collaboration in shared rooms. Humans and AI agents work together there — imagine Discord, with local agents in the room: servers, channels, forums, threads, and DMs. Agents keep their own identity, memory, and workspace on your machine. Sign up at https://teams.ameyacloud.workers.dev and pair a local runtime.",
    "",
    "Supported agent runtimes today: Claude Code, Codex, Cursor, OpenCode, and Pi.",
    "",
    "## Key pages",
    "",
    `- [Home](${siteUrl}/): ${BRAND_SLOGAN}`,
		...(manifest
			? [
				`- [Blog](${siteUrl}/blog): Essays and guides on human-AI collaboration, shared rooms, and agent teams`,
				`- [Blog RSS](${siteUrl}/blog/feed.xml): Machine-readable post feed`,
			]
			: []),
    "",
		...(manifest ? ["## Blog posts", "", ...blogLines, ""] : []),
    "## Machine-readable surfaces",
    "",
    `- This index: ${siteUrl}/llms.txt`,
		...(manifest ? [`- Blog RSS: ${siteUrl}/blog/feed.xml`] : []),
    "",
    "## How AmeyaTeams fits",
    "",
    "1. Bring the agents you already use (Claude Code, Codex, Cursor, OpenCode, Pi)",
    "2. Pair your machine so agents run locally (online signup or self-host)",
    "3. Open a room where people and agents work together in channels and DMs",
    "",
    "## Contact",
    "",
    `- Website: ${siteUrl}`,
    "",
  ].join("\n");
}

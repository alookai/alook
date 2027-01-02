import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AGENT_RUNTIME_PAGES } from "@/lib/agents";
import { COMPARE_PAGES } from "@/lib/compare";
import { PRICING_FAQS } from "@/app/pricing/pricing-faqs";
import { SECURITY_FAQS } from "@/app/security/security-content";
import { CAMPAIGN_LANDING_PAGES } from "@/components/home/campaign-landing-content";
import {
  CAMPAIGN_PILLAR_CONTENT,
  DISCORD_ALTERNATIVE_PILLAR,
} from "@/components/home/campaign-pillar-content";
import { DISCORD_ALTERNATIVE_FAQS } from "@/components/home/discord-alternative-content";
import { GET as getAgentsMd } from "@/app/agents.md/route";
import { GET as getAiTeamChatMd } from "@/app/ai-team-chat.md/route";
import { GET as getChatgptGroupChatMd } from "@/app/chatgpt-group-chat.md/route";
import { GET as getClaudeGroupChatMd } from "@/app/claude-group-chat.md/route";
import { GET as getDiscordAlternativeMd } from "@/app/discord-alternative.md/route";
import { GET as getIndexMd } from "@/app/index.md/route";
import { GET as getMultiplayerAiMd } from "@/app/multiplayer-ai.md/route";
import { GET as getPricingMd } from "@/app/pricing.md/route";
import { GET as getSecurityMd } from "@/app/security.md/route";
import { GET as getSlackAlternativeMd } from "@/app/slack-alternative.md/route";
import { GET as getSolutionsMd } from "@/app/solutions.md/route";
import { GET as getChatgptDotsCompareMd } from "@/app/compare/alook-vs-chatgpt-dots.md/route";
import { GET as getClaudeDuetCompareMd } from "@/app/compare/alook-vs-claude-duet.md/route";
import { GET as getSlackCompareMd } from "@/app/compare/alook-vs-slack.md/route";
import { GET as getClaudeAgentMd } from "@/app/agents/claude-code.md/route";
import {
  buildAgentRuntimeMd,
  buildAgentsMd,
  buildCompareMd,
  buildDiscordAlternativeMd,
  buildIndexMd,
  buildPricingMd,
  buildSecurityMd,
  buildSolutionsMd,
  createAgentRuntimeMarkdownResponse,
  createCampaignMarkdownResponse,
  createCompareMarkdownResponse,
  createMarkdownResponse,
} from "./markdown-mirrors";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../app");

describe("markdown mirror builders and static-export routes", () => {
  it("sets text/markdown, cache, nosniff, noindex, and canonical Link headers", async () => {
    const res = createMarkdownResponse("# Hello\n", "https://alook.ai/pricing");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=3600");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(res.headers.get("Link")).toBe('<https://alook.ai/pricing>; rel="canonical"');
    expect(await res.text()).toBe("# Hello\n");
  });

  it("renders /agents.md with all runtimes, self-host commands, and guardrails", async () => {
    const res = getAgentsMd();
    const body = await res.text();
    expect(body).toContain("# Alook for AI Agents");
    expect(body).toContain("npx @alook/app onboard");
    expect(body).toContain("npx @alook/app start\nnpx @alook/app stop");
    expect(body).not.toContain("```bash\nnpx @alook/app onboard\nnpx @alook/app start | stop");
    expect(body).toContain("private local settings");
    expect(body).toContain("plans charge only for more AI agents or machines, with zero token markup");
    for (const agent of AGENT_RUNTIME_PAGES) {
      expect(body).toContain(`https://alook.ai/agents/${agent.slug}.md`);
    }
    expect(buildAgentsMd("http://localhost:3000")).toContain("http://localhost:3000/agents.md");
  });

  it("renders /index.md, /pricing.md, and /security.md with full FAQ parity", async () => {
    const indexBody = await getIndexMd().text();
    expect(indexBody).toContain("# Alook");
    expect(indexBody).toContain("https://alook.ai/agents.md");
    expect(indexBody).toContain("https://alook.ai/solutions.md");
    expect(indexBody).toContain("https://alook.ai/ai-team-chat.md");
    expect(indexBody).toContain("https://alook.ai/slack-alternative.md");
    expect(buildIndexMd("http://localhost:3000")).toContain("http://localhost:3000/pricing.md");

    const pricingBody = await getPricingMd().text();
    expect(pricingBody).toContain("# Pricing — Free, Studio & House Plans — Alook");
    for (const faq of PRICING_FAQS) {
      expect(pricingBody).toContain(`### ${faq.question}`);
      expect(pricingBody).toContain(faq.answer);
    }
    expect(buildPricingMd("http://localhost:3000")).toContain("http://localhost:3000/pricing");

    const securityBody = await getSecurityMd().text();
    expect(securityBody).toContain("# Security & Self-Hosting — Alook");
    for (const faq of SECURITY_FAQS) {
      expect(securityBody).toContain(`### ${faq.question}`);
      expect(securityBody).toContain(faq.answer);
    }
    expect(buildSecurityMd("http://localhost:3000")).toContain("http://localhost:3000/security");

    const solutionsRes = getSolutionsMd();
    expect(solutionsRes.status).toBe(200);
    expect(solutionsRes.headers.get("Link")).toBe('<https://alook.ai/solutions>; rel="canonical"');
    const solutionsBody = await solutionsRes.text();
    expect(solutionsBody).toContain("# Alook Solutions — Shared Rooms for Teams and Local AI");
    expect(solutionsBody).toContain("https://alook.ai/multiplayer-ai.md");
    expect(solutionsBody).toContain("https://alook.ai/discord-alternative.md");
    expect(solutionsBody).toContain("https://alook.ai/slack-alternative.md");
    expect(buildSolutionsMd("http://localhost:3000")).toContain("http://localhost:3000/solutions");
  });

  it("covers every compare and agent runtime page with a force-static .md route and 404s unknown slugs", async () => {
    for (const page of COMPARE_PAGES) {
      expect(existsSync(resolve(appDir, `compare/${page.slug}.md/route.ts`))).toBe(true);
      const md = buildCompareMd(page);
      expect(md).toContain(`# Alook vs ${page.competitorName}`);
      expect(md).toContain(`| Factor | Alook | ${page.competitorName} |`);
      expect(md).toContain(page.faqs[0].question);
    }

    const slackRes = getSlackCompareMd();
    expect(slackRes.status).toBe(200);
    expect(await slackRes.text()).toContain("# Alook vs Slack AI Agents");
    const claudeDuetRes = getClaudeDuetCompareMd();
    expect(claudeDuetRes.status).toBe(200);
    expect(await claudeDuetRes.text()).toContain("# Alook vs Claude Duet");
    const chatgptDotsRes = getChatgptDotsCompareMd();
    expect(chatgptDotsRes.status).toBe(200);
    expect(await chatgptDotsRes.text()).toContain("# Alook vs ChatGPT Dots");
    expect(createCompareMarkdownResponse("unknown").status).toBe(404);

    for (const agent of AGENT_RUNTIME_PAGES) {
      expect(existsSync(resolve(appDir, `agents/${agent.slug}.md/route.ts`))).toBe(true);
      const md = buildAgentRuntimeMd(agent);
      expect(md).toContain(`# ${agent.name} in Alook`);
      expect(md).toContain("| Capability | Details |");
    }

    const claudeRes = getClaudeAgentMd();
    expect(claudeRes.status).toBe(200);
    expect(await claudeRes.text()).toContain("# Claude Code in Alook");
    expect(createAgentRuntimeMarkdownResponse("unknown").status).toBe(404);
  });

  it("renders all 6 root pillar .md mirror routes with canonical headers and full FAQ parity", async () => {
    const campaignRoutes = [
      ["multiplayer-ai", getMultiplayerAiMd],
      ["claude-group-chat", getClaudeGroupChatMd],
      ["chatgpt-group-chat", getChatgptGroupChatMd],
      ["ai-team-chat", getAiTeamChatMd],
      ["slack-alternative", getSlackAlternativeMd],
    ] as const;

    for (const [variant, handler] of campaignRoutes) {
      const page = CAMPAIGN_LANDING_PAGES[variant];
      const pillar = CAMPAIGN_PILLAR_CONTENT[variant];
      const res = handler();
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
      expect(res.headers.get("Link")).toBe(`<https://alook.ai${page.path}>; rel="canonical"`);
      const body = await res.text();
      expect(body).toContain(`# ${page.meta.title}`);
      expect(body).toContain(`Last updated: ${pillar.lastModified}`);
      expect(body).toContain(pillar.opener.directAnswer);
      expect(body).toContain(`## ${pillar.comparison.heading}`);
      if (pillar.setupSteps) {
        expect(body).toContain(`## ${pillar.setupSteps.heading}`);
        for (const step of pillar.setupSteps.steps) {
          expect(body).toContain(step.title);
        }
      }
      expect(body).not.toContain("—");
      for (const faq of pillar.faq.items) {
        expect(body).toContain(`### ${faq.question}`);
        expect(body).toContain(faq.answer);
      }
    }

    const multiplayerBody = await getMultiplayerAiMd().text();
    expect(multiplayerBody).toContain("Last updated: 2027-01-01");
    expect(multiplayerBody).toContain("## Start a multiplayer AI room in three steps");
    expect(multiplayerBody).toContain("Bring your own AI:");
    expect(multiplayerBody).toContain("without per-seat or 2-person caps?");
    expect(multiplayerBody).toContain("solo coding agent orchestrator");

    const chatgptBody = await getChatgptGroupChatMd().text();
    expect(chatgptBody).toContain("Last updated: 2027-01-02");
    expect(chatgptBody).toContain("https://alook.ai/blog/chatgpt-group-chat-retired-alternatives");
    expect(chatgptBody).toContain("https://alook.ai/ai-team-chat");
    expect(chatgptBody).not.toContain("/tools/");
    expect(chatgptBody.indexOf("## Start chatting in 30 seconds"))
      .toBeLessThan(chatgptBody.indexOf("## ChatGPT shared links vs"));

    const aiTeamChatBody = await getAiTeamChatMd().text();
    expect(aiTeamChatBody).toContain("Last updated: 2026-12-29");
    expect(aiTeamChatBody).toContain("https://alook.ai/blog/ai-team-chat-apps");
    expect(aiTeamChatBody).toContain("hard-block");

    const slackAlternativeBody = await getSlackAlternativeMd().text();
    expect(slackAlternativeBody).toContain("Last updated: 2026-12-29");
    expect(slackAlternativeBody).toContain("https://alook.ai/compare/alook-vs-slack");
    expect(slackAlternativeBody).toContain("https://alook.ai/blog/open-source-slack-alternatives");
    expect(slackAlternativeBody).toContain("Slack Bridge");
    expect(slackAlternativeBody).not.toMatch(/no need to switch/i);

    const discordRes = getDiscordAlternativeMd();
    expect(discordRes.status).toBe(200);
    expect(discordRes.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
    expect(discordRes.headers.get("Link")).toBe('<https://alook.ai/discord-alternative>; rel="canonical"');
    const discordBody = await discordRes.text();
    expect(discordBody).toContain("# Discord Alternative for Teams, Friends & AI Agents | Alook");
    expect(discordBody).toContain("Last updated: 2026-12-29");
    expect(discordBody).toContain(DISCORD_ALTERNATIVE_PILLAR.opener.directAnswer);
    expect(discordBody).toContain(`## ${DISCORD_ALTERNATIVE_PILLAR.comparison.heading}`);
    expect(discordBody).toContain(DISCORD_ALTERNATIVE_PILLAR.comparison.boundaryNote);
    expect(discordBody).toContain(`## ${DISCORD_ALTERNATIVE_PILLAR.workflows.heading}`);
    expect(discordBody).toContain(`## ${DISCORD_ALTERNATIVE_PILLAR.decisionSplit.heading}`);
    expect(discordBody).toContain("https://alook.ai/compare/alook-vs-slack");
    expect(discordBody).toContain("https://alook.ai/usecases/open-source-discord-maintainer");
    expect(discordBody).not.toContain("—");
    for (const faq of DISCORD_ALTERNATIVE_FAQS) {
      expect(discordBody).toContain(`### ${faq.question}`);
      expect(discordBody).toContain(faq.answer);
    }
    expect(buildDiscordAlternativeMd("http://localhost:3000")).toContain(
      "http://localhost:3000/discord-alternative",
    );
  });

  it("renders createCampaignMarkdownResponse for chatgpt-group-chat with retirement opener, 3-step setup, and guide link", async () => {
    const res = createCampaignMarkdownResponse("chatgpt-group-chat");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/markdown");
    expect(res.headers.get("Link")).toBe('<https://alook.ai/chatgpt-group-chat>; rel="canonical"');
    const body = await res.text();
    const chatgptPillar = CAMPAIGN_PILLAR_CONTENT["chatgpt-group-chat"];
    expect(body).toContain("July 2026");
    expect(body).toContain(`## ${chatgptPillar.setupSteps!.heading}`);
    for (const step of chatgptPillar.setupSteps!.steps) {
      expect(body).toContain(`**${step.step} (${step.title})**`);
    }
    expect(body).toContain("https://alook.ai/blog/chatgpt-group-chat-retired-alternatives");
  });
});

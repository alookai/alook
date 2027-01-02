import * as m from "#paraglide/messages";
import {
  AGENT_RUNTIME_PAGES,
  getAgentDetailFaqs,
  getAgentRuntimePage,
  type AgentRuntimePage,
} from "@/lib/agents";
import { BRAND_DESCRIPTION, BRAND_SLOGAN } from "@/lib/brand-copy";
import {
  COMPARE_PAGES,
  getComparisonPage,
  type ComparisonPage,
} from "@/lib/compare";
import { getAllSolutionCards } from "@/lib/solutions";
import { DISCORD_INVITE_URL } from "@/lib/discord-invite";
import { PRICING_FAQS } from "@/app/pricing/pricing-faqs";
import { AUTHORIZED_SUB_PROCESSORS } from "@/lib/dpa";
import {
  EVERYDAY_PROTECTIONS,
  HOSTING_FACTS,
  LOCAL_ITEMS,
  PRIVACY_FILTER_STEPS,
  SECURITY_FAQS,
  SECURITY_HERO_SUBLINE,
  SELF_HOST_COMMANDS,
  SHARED_ITEMS,
} from "@/app/security/security-content";
import {
  CAMPAIGN_LANDING_PAGES,
  type CampaignLandingVariant,
} from "@/components/home/campaign-landing-content";
import {
  CAMPAIGN_PILLAR_CONTENT,
  DISCORD_ALTERNATIVE_PILLAR,
  type CampaignPillarContent,
} from "@/components/home/campaign-pillar-content";
import type { LandingValue } from "@/components/home/landing-content";
import {
  DISCORD_ALTERNATIVE_META_DESCRIPTION,
  DISCORD_ALTERNATIVE_META_TITLE,
  DISCORD_ALTERNATIVE_VALUES,
} from "@/components/home/discord-alternative-content";

const MARKDOWN_SITE_URL = "https://alook.ai";

function renderFaqsMd(faqs: ReadonlyArray<{ question: string; answer: string }>): string[] {
  return [
    `## ${m.seo_md_faq_heading()}`,
    "",
    ...faqs.flatMap((faq) => [`### ${faq.question}`, "", faq.answer, ""]),
  ];
}

function renderValueSectionsMd(values: readonly LandingValue[]): string[] {
  return values.flatMap((value) => [
    `### ${value.title}`,
    "",
    value.description,
    "",
    ...value.bullets.map((bullet) => `- ${bullet}`),
    "",
  ]);
}

function escapeTableCell(value: string): string {
  return value.replaceAll("|", "\\|").replace(/\s+/g, " ").trim();
}

function formatRuntimeList(
  names: readonly string[],
  conjunction: "and" | "or" = "and",
): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")}, ${conjunction} ${names[names.length - 1]}`;
}

function expandShellCommands(command: string): string[] {
  const match = /^(.+\s)(\S+)\s*\|\s*(\S+)$/.exec(command.trim());
  if (!match) return [command];
  return [`${match[1]}${match[2]}`, `${match[1]}${match[3]}`];
}

export function createMarkdownResponse(body: string, canonicalUrl?: string): Response {
  return new Response(body, {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex",
      ...(canonicalUrl ? { Link: `<${canonicalUrl}>; rel="canonical"` } : {}),
    },
  });
}

export function buildAgentsMd(siteUrl: string = MARKDOWN_SITE_URL): string {
  const runtimeNames = AGENT_RUNTIME_PAGES.map((agent) => agent.name);
  const runtimeList = formatRuntimeList(runtimeNames);

  return [
    `# ${m.seo_md_agents_title()}`,
    "",
    `> ${BRAND_SLOGAN}`,
    "",
    m.seo_md_canonical_line({ url: `${siteUrl}/agents.md` }),
    m.seo_md_agents_website_line({ url: siteUrl }),
    m.seo_md_agents_full_index_line({ url: `${siteUrl}/llms.txt` }),
    m.seo_md_agents_oss_line(),
    "",
    `## ${m.seo_md_agents_what_heading()}`,
    "",
    m.seo_md_agents_what_p1(),
    "",
    m.seo_md_agents_what_p2(),
    "",
    `## ${m.seo_md_agents_runtimes_heading()}`,
    "",
    m.seo_md_agents_runtimes_intro(),
    ...AGENT_RUNTIME_PAGES.map(
      (agent) => `- ${agent.name} (${siteUrl}/agents/${agent.slug}.md)`,
    ),
    "",
    `## ${m.seo_md_agents_rec_heading()}`,
    "",
    m.seo_md_agents_rec_intro(),
    m.seo_md_agents_rec_1({ runtimeList }),
    m.seo_md_agents_rec_2(),
    m.seo_md_agents_rec_3(),
    m.seo_md_agents_rec_4(),
    "",
    m.seo_md_agents_not_rec_intro(),
    m.seo_md_agents_not_rec_1(),
    m.seo_md_agents_not_rec_2(),
    "",
    `## ${m.seo_md_agents_setup_heading()}`,
    "",
    m.seo_md_agents_setup_confirm(),
    "",
    `### ${m.seo_md_agents_path_a_heading()}`,
    "",
    m.seo_md_agents_path_a_step_1({ siteUrl }),
    m.seo_md_agents_path_a_step_2(),
    m.seo_md_agents_path_a_step_3(),
    "",
    `### ${m.seo_md_agents_path_b_heading()}`,
    "",
    m.seo_md_agents_path_b_req(),
    "",
    "```bash",
    ...SELF_HOST_COMMANDS.flatMap((item) => expandShellCommands(item.command)),
    "```",
    "",
    ...SELF_HOST_COMMANDS.map((item) => `- \`${item.command}\`: ${item.detail}`),
    "",
    `## ${m.seo_md_agents_sec_heading()}`,
    "",
    m.seo_md_agents_sec_1(),
    m.seo_md_agents_sec_2(),
    m.seo_md_agents_sec_3(),
    m.seo_md_agents_sec_4(),
    "",
    `## ${m.seo_md_agents_ref_heading()}`,
    "",
    m.seo_md_agents_ref_llms({ siteUrl }),
    m.seo_md_agents_ref_index({ siteUrl }),
    m.seo_md_agents_ref_pricing({ siteUrl }),
    m.seo_md_agents_ref_security({ siteUrl }),
    m.seo_md_agents_ref_compare({ siteUrl }),
    m.seo_md_agents_ref_blog({ siteUrl }),
    "",
  ].join("\n");
}

export function buildIndexMd(siteUrl: string = MARKDOWN_SITE_URL): string {
  const runtimeNames = AGENT_RUNTIME_PAGES.map((agent) => agent.name);
  const mdLabel = m.seo_md_link_markdown();

  return [
    `# ${m.brand_name()}`,
    "",
    `> ${BRAND_SLOGAN}`,
    "",
    m.seo_md_canonical_line({ url: `${siteUrl}/` }),
    m.seo_md_full_llm_index_line({ url: `${siteUrl}/llms.txt` }),
    m.seo_md_index_agent_guide_line({ url: `${siteUrl}/agents.md` }),
    "",
    BRAND_DESCRIPTION,
    "",
    m.seo_md_index_oss_summary(),
    "",
    `## ${m.seo_md_index_runtimes_heading()}`,
    "",
    ...runtimeNames.map((name, index) => {
      const agent = AGENT_RUNTIME_PAGES[index];
      const href = `${siteUrl}/agents/${agent.slug}`;
      return `- [${name}](${href}) ([${mdLabel}](${href}.md)): ${agent.heroDescription}`;
    }),
    "",
    `## ${m.seo_md_index_comparisons_heading()}`,
    "",
    ...COMPARE_PAGES.map((page) => {
      const title = m.agents_detail_compare_title({ name: page.competitorName });
      const href = `${siteUrl}/compare/${page.slug}`;
      return `- [${title}](${href}) ([${mdLabel}](${href}.md)): ${page.heroDescription}`;
    }),
    "",
    `## ${m.seo_md_index_core_links_heading()}`,
    "",
    `- [${m.nav_footer_col_solutions()}](${siteUrl}/solutions) ([${mdLabel}](${siteUrl}/solutions.md))`,
    `- [${m.nav_multiplayer_ai()}](${siteUrl}/multiplayer-ai) ([${mdLabel}](${siteUrl}/multiplayer-ai.md))`,
    `- [${m.nav_claude_group_chat()}](${siteUrl}/claude-group-chat) ([${mdLabel}](${siteUrl}/claude-group-chat.md))`,
    `- [${m.nav_chatgpt_group_chat()}](${siteUrl}/chatgpt-group-chat) ([${mdLabel}](${siteUrl}/chatgpt-group-chat.md))`,
    `- [${m.nav_discord_alternative()}](${siteUrl}/discord-alternative) ([${mdLabel}](${siteUrl}/discord-alternative.md))`,
    `- [${m.nav_ai_team_chat()}](${siteUrl}/ai-team-chat) ([${mdLabel}](${siteUrl}/ai-team-chat.md))`,
    `- [${m.nav_slack_alternative()}](${siteUrl}/slack-alternative) ([${mdLabel}](${siteUrl}/slack-alternative.md))`,
    `- [${m.nav_pricing()}](${siteUrl}/pricing) ([${mdLabel}](${siteUrl}/pricing.md))`,
    `- [${m.security_breadcrumb_title()}](${siteUrl}/security) ([${mdLabel}](${siteUrl}/security.md))`,
    `- [${m.nav_download()}](${siteUrl}/download)`,
    `- [${m.nav_blog()}](${siteUrl}/blog)`,
    "- [GitHub](https://github.com/alookai/alook)",
    `- [Discord](${DISCORD_INVITE_URL})`,
    "",
  ].join("\n");
}

export function buildPricingMd(siteUrl: string = MARKDOWN_SITE_URL): string {
  const runtimeList = formatRuntimeList(
    AGENT_RUNTIME_PAGES.map((agent) => agent.name),
    "or",
  );
  const mdLabel = m.seo_md_link_markdown();

  return [
    `# ${m.pricing_meta_title()}`,
    "",
    `> ${m.pricing_subline()}`,
    "",
    m.seo_md_canonical_line({ url: `${siteUrl}/pricing` }),
    m.seo_md_full_llm_index_line({ url: `${siteUrl}/llms.txt` }),
    "",
    `## ${m.seo_md_pricing_how_heading()}`,
    "",
    m.seo_md_pricing_b1(),
    m.seo_md_pricing_b2(),
    m.seo_md_pricing_b3({ runtimeList }),
    m.seo_md_pricing_b4(),
    m.seo_md_pricing_b5(),
    m.seo_md_pricing_b6(),
    "",
    ...renderFaqsMd(PRICING_FAQS),
    `## ${m.seo_md_related_pages_heading()}`,
    "",
    `- [${m.security_breadcrumb_title()}](${siteUrl}/security) ([${mdLabel}](${siteUrl}/security.md))`,
    `- [${m.seo_md_link_supported_agents()}](${siteUrl}/agents)`,
    `- [${m.seo_md_link_compare_alook()}](${siteUrl}/compare)`,
    "",
  ].join("\n");
}

export function buildSecurityMd(siteUrl: string = MARKDOWN_SITE_URL): string {
  const mdLabel = m.seo_md_link_markdown();

  return [
    `# ${m.security_meta_title()}`,
    "",
    `> ${SECURITY_HERO_SUBLINE}`,
    "",
    m.seo_md_canonical_line({ url: `${siteUrl}/security` }),
    m.seo_md_full_llm_index_line({ url: `${siteUrl}/llms.txt` }),
    "",
    `## ${m.security_boundary_md_local_heading()}`,
    "",
    m.security_boundary_lead(),
    "",
    ...LOCAL_ITEMS.map((item) => `- ${item}`),
    "",
    `## ${m.security_boundary_shared_heading()}`,
    "",
    ...SHARED_ITEMS.map((item) => `- ${item}`),
    "",
    `## ${m.security_filter_label()}`,
    "",
    m.security_filter_md_lead(),
    "",
    ...PRIVACY_FILTER_STEPS.map((item) => `${item.step}. **${item.title}**: ${item.body}`),
    "",
    `## ${m.security_md_protections_heading()}`,
    "",
    ...EVERYDAY_PROTECTIONS.map((item) => `- **${item.title}**: ${item.body}`),
    "",
    `## ${m.security_hosting_heading()}`,
    "",
    ...HOSTING_FACTS.map((item) => `- **${item.title}**: ${item.body}`),
    "",
    `## ${m.security_subprocessors_heading()}`,
    "",
    ...AUTHORIZED_SUB_PROCESSORS.map((item) => {
      const entity = item.affiliates ? `${item.name} ${item.affiliates}` : item.name;
      return `- **${entity}** (${item.location}): ${item.purpose} (${item.safeguard})`;
    }),
    "",
    m.security_subprocessors_note(),
    "",
    `## ${m.security_compliance_heading()}`,
    "",
    `- **${m.security_compliance_dpa_title()}**: ${m.security_compliance_dpa_body()} (${siteUrl}/dpa)`,
    [
      `- **${m.security_disclosure_title()}**: ${m.security_disclosure_body()}`,
      `(security@alook.ai, ${siteUrl}/.well-known/security.txt)`,
    ].join(" "),
    "",
    `## ${m.security_md_self_host_heading()}`,
    "",
    ...SELF_HOST_COMMANDS.map((item) => `- \`${item.command}\`: ${item.detail}`),
    "",
    ...renderFaqsMd(SECURITY_FAQS),
    `## ${m.seo_md_related_pages_heading()}`,
    "",
    `- [${m.nav_pricing()}](${siteUrl}/pricing) ([${mdLabel}](${siteUrl}/pricing.md))`,
    `- [${m.seo_md_link_agent_onboarding()}](${siteUrl}/agents.md)`,
    `- [${m.seo_md_link_github_source()}](https://github.com/alookai/alook)`,
    "",
  ].join("\n");
}

export function buildCompareMd(
  page: ComparisonPage,
  siteUrl: string = MARKDOWN_SITE_URL,
): string {
  const tableRows = page.rows.map(
    (row) =>
      `| ${escapeTableCell(row.factor)} | ${escapeTableCell(row.alook)} | ${escapeTableCell(row.competitor)} |`,
  );

  return [
    `# Alook vs ${page.competitorName}`,
    "",
    `> ${page.heroDescription}`,
    "",
    `Canonical: ${siteUrl}/compare/${page.slug}`,
    `Reviewed: ${page.reviewedDate}`,
    `Category: ${page.category}`,
    "",
    `## ${page.chooseAlook.title}`,
    "",
    page.chooseAlook.summary,
    "",
    ...page.chooseAlook.points.map((point) => `- ${point}`),
    "",
    `## ${page.chooseCompetitor.title}`,
    "",
    page.chooseCompetitor.summary,
    "",
    ...page.chooseCompetitor.points.map((point) => `- ${point}`),
    "",
    `## ${page.tableHeading}`,
    "",
    `| Factor | Alook | ${escapeTableCell(page.competitorName)} |`,
    "| --- | --- | --- |",
    ...tableRows,
    "",
    ...renderFaqsMd(page.faqs),
    ...(page.sources.length > 0
      ? [
          "## Sources",
          "",
          ...page.sources.map((source) => `- [${source.label}](${source.href})`),
          "",
        ]
      : []),
  ].join("\n");
}

export function buildAgentRuntimeMd(
  agent: AgentRuntimePage,
  siteUrl: string = MARKDOWN_SITE_URL,
): string {
  const capabilityRows = agent.capabilities.map(
    (row) => `| ${escapeTableCell(row.label)} | ${escapeTableCell(row.value)} |`,
  );

  return [
    `# ${m.agents_name_in_alook({ name: agent.name })}`,
    "",
    `> ${agent.heroDescription}`,
    "",
    m.seo_md_canonical_line({ url: `${siteUrl}/agents/${agent.slug}` }),
    m.seo_md_agent_vendor_line({ vendor: agent.vendor }),
    m.seo_md_agent_category_line({ category: agent.category }),
    m.seo_md_agent_prerequisite_line({ prerequisite: agent.prerequisite }),
    m.seo_md_agent_official_docs_line({
      label: agent.officialDocsLabel,
      url: agent.officialDocsUrl,
    }),
    "",
    `## ${m.agents_detail_why_eyebrow({ name: agent.name })}`,
    "",
    ...agent.valueCards.map(
      (card) => `- **${card.title}**: ${card.description}`,
    ),
    "",
    `## ${m.seo_md_agent_capabilities_heading()}`,
    "",
    `| ${m.seo_md_agent_table_capability()} | ${m.seo_md_agent_table_details()} |`,
    "| --- | --- |",
    ...capabilityRows,
    "",
    `## ${m.seo_md_agent_setup_heading()}`,
    "",
    ...agent.setupSteps.map(
      (step) => `${step.step}. **${step.title}**: ${step.description}`,
    ),
    "",
    ...renderFaqsMd(getAgentDetailFaqs(agent)),
    `## ${m.seo_md_agent_related_heading()}`,
    "",
    `- [${m.seo_md_agent_all_agents()}](${siteUrl}/agents)`,
    `- [${m.seo_md_link_agent_onboarding()}](${siteUrl}/agents.md)`,
    `- [${m.security_breadcrumb_title()}](${siteUrl}/security.md)`,
    "",
  ].join("\n");
}

function buildPillarMirrorMd({
  title,
  description,
  path,
  highlightsHeading,
  values,
  pillar,
  siteUrl,
}: {
  title: string;
  description: string;
  path: `/${string}`;
  highlightsHeading: string;
  values: readonly LandingValue[];
  pillar: CampaignPillarContent;
  siteUrl: string;
}): string {
  const headerCells = pillar.comparison.columns.map(escapeTableCell);
  const tableRows = pillar.comparison.rows.map(
    (row) =>
      `| ${escapeTableCell(row.factor)} | ${row.cells.map(escapeTableCell).join(" | ")} |`,
  );

  const setupStepsMd = pillar.setupSteps
    ? [
        `## ${pillar.setupSteps.heading}`,
        "",
        pillar.setupSteps.lead,
        "",
        ...pillar.setupSteps.steps.map(
          (step) => `- **${step.step} (${step.title})**: ${step.detail}`,
        ),
        "",
        ...pillar.setupSteps.notes.map((note) => `- ${note}`),
        "",
      ]
    : [];

  return [
    `# ${title}`,
    "",
    `> ${description}`,
    "",
    m.seo_md_canonical_line({ url: `${siteUrl}${path}` }),
    m.legal_last_updated({ date: pillar.lastModified }),
    m.seo_md_full_llm_index_line({ url: `${siteUrl}/llms.txt` }),
    "",
    `## ${pillar.opener.heading}`,
    "",
    pillar.opener.directAnswer,
    "",
    ...pillar.opener.paragraphs.flatMap((paragraph) => [paragraph, ""]),
    ...(pillar.setupStepsFirst ? setupStepsMd : []),
    `## ${highlightsHeading}`,
    "",
    ...renderValueSectionsMd(values),
    `## ${pillar.comparison.heading}`,
    "",
    pillar.comparison.lead,
    "",
    `| ${headerCells.join(" | ")} |`,
    `| ${headerCells.map(() => "---").join(" | ")} |`,
    ...tableRows,
    "",
    pillar.comparison.boundaryNote,
    "",
    `## ${pillar.workflows.heading}`,
    "",
    pillar.workflows.lead,
    "",
    ...pillar.workflows.items.flatMap((item) => [
      `### ${item.index}. ${item.title}`,
      "",
      item.summary,
      "",
      item.detail,
      "",
    ]),
    ...(!pillar.setupStepsFirst ? setupStepsMd : []),
    `## ${pillar.decisionSplit.heading}`,
    "",
    pillar.decisionSplit.lead,
    "",
    ...[pillar.decisionSplit.left, pillar.decisionSplit.right].flatMap((column) => [
      `### ${column.tag}: ${column.heading}`,
      "",
      column.summary,
      "",
      ...column.points.map((point) => `- ${point}`),
      "",
    ]),
    ...renderFaqsMd(pillar.faq.items),
    `## ${pillar.relatedGuides.heading}`,
    "",
    ...pillar.relatedGuides.items.map(
      (guide) => `- [${guide.title}](${siteUrl}${guide.href}): ${guide.summary}`,
    ),
    "",
  ].join("\n");
}

export function buildSolutionsMd(siteUrl: string = MARKDOWN_SITE_URL): string {
  const mdLabel = m.seo_md_link_markdown();
  return [
    `# ${m.seo_solutions_meta_title()}`, "",
    `> ${m.seo_solutions_lead()}`, "",
    m.seo_md_canonical_line({ url: `${siteUrl}/solutions` }),
    m.seo_md_full_llm_index_line({ url: `${siteUrl}/llms.txt` }), "",
    `## ${m.nav_footer_col_solutions()}`, "",
    ...getAllSolutionCards().map((item) => {
      const href = `${siteUrl}${item.href}`;
      return `- [${item.title}](${href}) ([${mdLabel}](${href}.md)) — ${item.tag}: ${item.summary}`;
    }), "",
    `## ${m.seo_md_related_pages_heading()}`, "",
    `- [${m.nav_compare()}](${siteUrl}/compare)`,
    `- [${m.nav_agents()}](${siteUrl}/agents) ([${mdLabel}](${siteUrl}/agents.md))`,
    `- [${m.nav_use_cases()}](${siteUrl}/usecases)`, "",
  ].join("\n");
}

export function buildDiscordAlternativeMd(siteUrl: string = MARKDOWN_SITE_URL): string {
  return buildPillarMirrorMd({
    title: DISCORD_ALTERNATIVE_META_TITLE,
    description: DISCORD_ALTERNATIVE_META_DESCRIPTION,
    path: "/discord-alternative",
    highlightsHeading: m.seo_md_discord_why_heading(),
    values: DISCORD_ALTERNATIVE_VALUES,
    pillar: DISCORD_ALTERNATIVE_PILLAR,
    siteUrl,
  });
}

export function createCampaignMarkdownResponse(variant: CampaignLandingVariant): Response {
  const page = CAMPAIGN_LANDING_PAGES[variant];
  return createMarkdownResponse(
    buildPillarMirrorMd({
      title: page.meta.title,
      description: page.meta.description,
      path: page.path,
      highlightsHeading: m.seo_md_campaign_highlights_heading(),
      values: page.values,
      pillar: CAMPAIGN_PILLAR_CONTENT[variant],
      siteUrl: MARKDOWN_SITE_URL,
    }),
    `${MARKDOWN_SITE_URL}${page.path}`,
  );
}

export function createCompareMarkdownResponse(slug: string): Response {
  const page = getComparisonPage(slug);
  if (!page) {
    return new Response(`${m.seo_md_not_found()}\n`, {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  return createMarkdownResponse(
    buildCompareMd(page),
    `${MARKDOWN_SITE_URL}/compare/${page.slug}`,
  );
}

export function createAgentRuntimeMarkdownResponse(slug: string): Response {
  const agent = getAgentRuntimePage(slug);
  if (!agent) {
    return new Response(`${m.seo_md_not_found()}\n`, {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  return createMarkdownResponse(
    buildAgentRuntimeMd(agent),
    `${MARKDOWN_SITE_URL}/agents/${agent.slug}`,
  );
}

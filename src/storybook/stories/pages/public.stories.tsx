import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import ChangelogPage from "@/app/changelog/page"
import SolutionsPage from "@/app/solutions/page"
import ToolsHubPage from "@/app/tools/page"
import AgentRulesConverterPage from "@/app/tools/agent-rules-converter/page"
import AgentsMdGeneratorPage from "@/app/tools/agents-md-generator/page"
import AiAgentCostCalculatorPage from "@/app/tools/ai-agent-cost-calculator/page"
import ClaudeCodeGuardrailsBuilderPage from "@/app/tools/claude-code-guardrails-builder/page"
import ClaudeCodeSessionViewerPage from "@/app/tools/claude-code-session-viewer/page"
import ClaudeContextWindowCalculatorPage from "@/app/tools/claude-context-window-calculator/page"
import CodexConfigGeneratorPage from "@/app/tools/codex-config-generator/page"
import McpConfigConverterPage from "@/app/tools/mcp-config-converter/page"
import OpenCodeConfigGeneratorPage from "@/app/tools/opencode-config-generator/page"
import SkillMdGeneratorPage from "@/app/tools/skill-md-generator/page"
import ContactPage from "@/app/contact/page"
import SecurityPage from "@/app/security/page"
import HomePage from "@/app/(home)/page"
import DemoPage from "@/app/demo/page"
import PrivacyPage from "@/app/privacy/page"
import PrivacyLayout from "@/app/privacy/layout"
import TermsPage from "@/app/terms/page"
import TermsLayout from "@/app/terms/layout"
import DpaPage from "@/app/dpa/page"
import DpaLayout from "@/app/dpa/layout"
import { DownloadPageView } from "@/components/download/download-page"
import ErrorPage from "@/app/error"
import NotFoundPage from "@/app/not-found"

const meta = { title: "Web/Pages/Public pages", tags: ["ai-generated"], parameters: { layout: "fullscreen", docs: { description: { component: "Real public page compositions. Local preview data does not confirm external navigation, downloads or server operations." } } } } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>
export const Home: Story = { render: () => <HomePage /> }
export const CommunityDemo: Story = { render: () => <DemoPage /> }
export const Contact: Story = { render: () => <ContactPage /> }
export const Security: Story = { render: () => <SecurityPage /> }
export const Changelog: Story = { render: () => <ChangelogPage /> }
export const Solutions: Story = { render: () => <SolutionsPage /> }
export const ToolsHub: Story = { render: () => <ToolsHubPage /> }
export const AgentRulesConverter: Story = { render: () => <AgentRulesConverterPage /> }
export const AgentsMdGenerator: Story = { render: () => <AgentsMdGeneratorPage /> }
export const AiAgentCostCalculator: Story = { render: () => <AiAgentCostCalculatorPage /> }
export const ClaudeCodeGuardrailsBuilder: Story = { render: () => <ClaudeCodeGuardrailsBuilderPage /> }
export const ClaudeCodeSessionViewer: Story = { render: () => <ClaudeCodeSessionViewerPage /> }
export const ClaudeContextWindowCalculator: Story = { render: () => <ClaudeContextWindowCalculatorPage /> }
export const CodexConfigGenerator: Story = { render: () => <CodexConfigGeneratorPage /> }
export const McpConfigConverter: Story = { render: () => <McpConfigConverterPage /> }
export const OpenCodeConfigGenerator: Story = { render: () => <OpenCodeConfigGeneratorPage /> }
export const SkillMdGenerator: Story = { render: () => <SkillMdGeneratorPage /> }
export const Privacy: Story = { render: () => <PrivacyLayout><PrivacyPage /></PrivacyLayout> }
export const Terms: Story = { render: () => <TermsLayout><TermsPage /></TermsLayout> }
export const Dpa: Story = { render: () => <DpaLayout><DpaPage /></DpaLayout> }
export const DownloadsUnavailable: Story = { render: () => <DownloadPageView catalog={{ installers: [], unavailable: true }} /> }
export const Error: Story = { render: () => <div className="flex min-h-160"><ErrorPage error={new globalThis.Error("Local preview")} reset={fn()} /></div> }
export const NotFound: Story = { render: () => <div className="flex min-h-160"><NotFoundPage /></div> }

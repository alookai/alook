"use client"

import { useMemo, useState, type ReactNode } from "react"
import Link from "next/link"
import { ArrowRight, ArrowUpRight, Check, ChevronDown, Code2Icon, Copy, Download, FileText, RotateCcw } from "@/components/icons/lucide"
import technostalgia from "@/components/brand/technostalgia"
import landing from "@/components/home/landing-page.module.css"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useEmbedMode } from "@/hooks/use-embed-mode"
import { useTransientState } from "@/hooks/use-transient-state"
import {
  AGENTS_MD_TOOL_URL,
  CODING_AGENTS,
  COLLABORATION_MODES,
  DEFAULT_GENERATOR_CONFIG,
  ENGINEERING_GUARDRAILS,
  OUTPUT_FORMATS,
  STARTER_PRESETS,
  TECH_STACKS,
  buildAgentsMdEmbedCode,
  generateAgentsMd,
  getTechStackSpec,
  type CodingAgentId,
  type CollaborationMode,
  type GeneratorConfig,
  type GuardrailId,
  type OutputFormat,
  type TechStackId,
} from "@/lib/tools/agents-md-generator"
import styles from "./agents-md-generator.module.css"

const EMBED_SNIPPET = buildAgentsMdEmbedCode()

type PreviewLineToken = { text: string; kind: "fence" | "comment" | "heading" | "plain" }

function classifyMarkdownLines(content: string): PreviewLineToken[] {
  let inCodeBlock = false
  return content.split("\n").map((text) => {
    if (text.startsWith("```")) {
      inCodeBlock = !inCodeBlock
      return { text, kind: "fence" }
    }
    if (inCodeBlock && text.startsWith("#")) return { text, kind: "comment" }
    if (!inCodeBlock && (text.startsWith("# ") || text.startsWith("## "))) return { text, kind: "heading" }
    return { text, kind: "plain" }
  })
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return false
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

function downloadMarkdownFile(filename: string, content: string) {
  if (typeof document === "undefined" || typeof URL === "undefined") return
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" })
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
}

function MarkdownPreview({ content }: { content: string }) {
  const tokens = useMemo(() => classifyMarkdownLines(content), [content])
  return (
    <pre className={styles.previewCode} data-testid="agents-md-preview">
      <code>
        {tokens.map((line, index) => {
          const className =
            line.kind === "fence"
              ? styles.mdFence
              : line.kind === "comment"
                ? styles.mdComment
                : line.kind === "heading"
                  ? styles.mdHeading
                  : undefined
          return (
            <span key={`${index}-${line.text.slice(0, 16)}`} className={className}>
              {line.text}
              {index < tokens.length - 1 ? "\n" : ""}
            </span>
          )
        })}
      </code>
    </pre>
  )
}

function AgentsMdGeneratorWorkbench({ isEmbed }: { isEmbed: boolean }) {
  const [config, setConfig] = useState<GeneratorConfig>(DEFAULT_GENERATOR_CONFIG)
  const [copiedState, setCopiedState] = useTransientState<"markdown" | "embed">(2000)
  const generated = useMemo(() => generateAgentsMd(config), [config])
  const stackSpec = getTechStackSpec(config.stack)
  const fileLabel = config.format === "both" ? "AGENTS.md + CLAUDE.md" : generated.filename

  function handleStackChange(nextStackId: TechStackId) {
    setConfig((prev) => {
      const prevSpec = getTechStackSpec(prev.stack)
      const nextSpec = getTechStackSpec(nextStackId)
      return {
        ...prev,
        stack: nextStackId,
        projectName: !prev.projectName.trim() || prev.projectName === prevSpec.defaultProjectName ? nextSpec.defaultProjectName : prev.projectName,
        testCommand: !prev.testCommand.trim() || prev.testCommand === prevSpec.defaultTestCommand ? nextSpec.defaultTestCommand : prev.testCommand,
        lintCommand: !prev.lintCommand.trim() || prev.lintCommand === prevSpec.defaultLintCommand ? nextSpec.defaultLintCommand : prev.lintCommand,
      }
    })
  }

  function toggleAgent(agentId: CodingAgentId) {
    setConfig((prev) => ({
      ...prev,
      agents: prev.agents.includes(agentId) ? prev.agents.filter((id) => id !== agentId) : [...prev.agents, agentId],
    }))
  }

  function toggleGuardrail(guardrailId: GuardrailId, checked: boolean) {
    setConfig((prev) => ({
      ...prev,
      guardrails: checked
        ? prev.guardrails.includes(guardrailId) ? prev.guardrails : [...prev.guardrails, guardrailId]
        : prev.guardrails.filter((id) => id !== guardrailId),
    }))
  }

  return (
    <section
      className={isEmbed ? "pb-3" : "pb-14"}
      aria-label="AGENTS.md and CLAUDE.md interactive generator"
    >
      <div className={isEmbed ? "mx-auto w-full max-w-295" : "mx-auto w-[calc(100%-32px)] max-w-295 sm:w-[calc(100%-48px)]"}>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Quick starter presets">
            <span className="text-sm font-medium text-muted-foreground">Quick presets:</span>
            {STARTER_PRESETS.map((preset) => (
              <Button key={preset.id} type="button" variant="outline" size="sm" className="h-8 px-3 text-xs" onClick={() => setConfig(preset.config)}>
                {preset.label}
              </Button>
            ))}
          </div>
          <Button type="button" variant="ghost" size="sm" className="h-8 px-2.5 text-xs text-muted-foreground" onClick={() => setConfig(DEFAULT_GENERATOR_CONFIG)}>
            <RotateCcw className="size-3.5" aria-hidden="true" />
            Reset
          </Button>
        </div>

        <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.06fr)]">
          <Card className={`${styles.panelCard} gap-5 p-4 sm:p-5`}>
            <div className="flex flex-col gap-2">
              <span className="font-heading text-sm font-semibold" id="output-format-label">1. Output format</span>
              <Tabs
                value={config.format}
                onValueChange={(value) => {
                  if (value === "agents-md" || value === "claude-md" || value === "both") {
                    setConfig((prev) => ({ ...prev, format: value as OutputFormat }))
                  }
                }}
              >
                <TabsList aria-labelledby="output-format-label" className="w-full justify-between">
                  {OUTPUT_FORMATS.map((option) => (
                    <TabsTrigger key={option.id} value={option.id} className="flex-1">{option.label}</TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
            </div>

            <div className="flex flex-col gap-2">
              <span className="font-heading text-sm font-semibold" id="tech-stack-label">2. Tech stack preset</span>
              <div className="flex flex-wrap gap-2" role="group" aria-labelledby="tech-stack-label">
                {TECH_STACKS.map((stack) => {
                  const selected = config.stack === stack.id
                  return (
                    <Button
                      key={stack.id}
                      type="button"
                      variant="outline"
                      aria-pressed={selected}
                      data-selected={selected ? "true" : undefined}
                      className={`${styles.chipButton} ${selected ? "font-semibold" : ""}`}
                      onClick={() => handleStackChange(stack.id)}
                    >
                      {selected ? <Check className="size-3.5" aria-hidden="true" /> : null}
                      {stack.label}
                    </Button>
                  )
                })}
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <span className="font-heading text-sm font-semibold">3. Project &amp; primary commands</span>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5 sm:col-span-2">
                  <Label htmlFor="agents-md-project-name">Project name</Label>
                  <Input
                    id="agents-md-project-name"
                    value={config.projectName}
                    onChange={(event) => setConfig((prev) => ({ ...prev, projectName: event.target.value }))}
                    placeholder={stackSpec.defaultProjectName}
                    className="h-9.5 font-mono text-sm"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="agents-md-test-command">Test command</Label>
                  <Input
                    id="agents-md-test-command"
                    value={config.testCommand}
                    onChange={(event) => setConfig((prev) => ({ ...prev, testCommand: event.target.value }))}
                    placeholder={stackSpec.defaultTestCommand}
                    className="h-9.5 font-mono text-sm"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="agents-md-lint-command">Lint &amp; typecheck command</Label>
                  <Input
                    id="agents-md-lint-command"
                    value={config.lintCommand}
                    onChange={(event) => setConfig((prev) => ({ ...prev, lintCommand: event.target.value }))}
                    placeholder={stackSpec.defaultLintCommand}
                    className="h-9.5 font-mono text-sm"
                  />
                </div>
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <span className="font-heading text-sm font-semibold" id="active-agents-label">4. Active coding agents</span>
              <div className="flex flex-wrap gap-2" role="group" aria-labelledby="active-agents-label">
                {CODING_AGENTS.map((agent) => {
                  const selected = config.agents.includes(agent.id)
                  return (
                    <Button
                      key={agent.id}
                      type="button"
                      variant="outline"
                      aria-pressed={selected}
                      data-selected={selected ? "true" : undefined}
                      className={`${styles.chipButton} ${selected ? "font-semibold" : ""}`}
                      onClick={() => toggleAgent(agent.id)}
                    >
                      {selected ? <Check className="size-3.5" aria-hidden="true" /> : null}
                      {agent.label}
                    </Button>
                  )
                })}
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <span className="font-heading text-sm font-semibold" id="collab-mode-label">5. Collaboration mode</span>
              <RadioGroup
                aria-labelledby="collab-mode-label"
                value={config.collaboration}
                onValueChange={(value) => {
                  if (value === "solo" || value === "multi-agent-review" || value === "shared-team-rooms") {
                    setConfig((prev) => ({ ...prev, collaboration: value as CollaborationMode }))
                  }
                }}
              >
                {COLLABORATION_MODES.map((mode) => {
                  const selected = config.collaboration === mode.id
                  const itemId = `collab-mode-${mode.id}`
                  return (
                    <label
                      key={mode.id}
                      htmlFor={itemId}
                      data-selected={selected ? "true" : undefined}
                      className={`${styles.radioCard} flex cursor-pointer items-start gap-2.5 rounded-xl px-3 py-2.5 transition-colors`}
                    >
                      <RadioGroupItem id={itemId} value={mode.id} className="mt-0.5" />
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <span className="text-sm font-semibold leading-snug">{mode.label}</span>
                        <span className="text-xs leading-normal text-muted-foreground">{mode.summary}</span>
                      </span>
                    </label>
                  )
                })}
              </RadioGroup>
            </div>

            <div className="flex flex-col gap-2">
              <span className="font-heading text-sm font-semibold">6. Engineering guardrails</span>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {ENGINEERING_GUARDRAILS.map((guardrail) => {
                  const checked = config.guardrails.includes(guardrail.id)
                  const checkboxId = `guardrail-${guardrail.id}`
                  return (
                    <label
                      key={guardrail.id}
                      htmlFor={checkboxId}
                      className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm leading-snug transition-colors hover:bg-muted sm:min-h-9"
                    >
                      <Checkbox id={checkboxId} checked={checked} onCheckedChange={(next) => toggleGuardrail(guardrail.id, Boolean(next))} />
                      <span>{guardrail.label}</span>
                    </label>
                  )
                })}
              </div>
            </div>
          </Card>

          <Card className={`${styles.panelCard} gap-4 p-4 sm:p-5 ${isEmbed ? "" : "lg:sticky lg:top-19"}`}>
            <CardHeader className="flex flex-wrap items-center justify-between gap-3 p-0">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="secondary" className="font-mono text-xs">
                  <FileText className="size-3.5" aria-hidden="true" />
                  {fileLabel}
                </Badge>
                <span className="font-mono text-xs text-muted-foreground">
                  {generated.lineCount} lines · ~{generated.estimatedTokens} tokens
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  onClick={async () => {
                    if (await copyTextToClipboard(generated.content)) setCopiedState("markdown")
                  }}
                >
                  {copiedState === "markdown" ? <><Check className="size-3.5" aria-hidden="true" />Copied</> : <><Copy className="size-3.5" aria-hidden="true" />Copy Markdown</>}
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={() => downloadMarkdownFile(generated.filename, generated.content)}>
                  <Download className="size-3.5" aria-hidden="true" />
                  Download .md
                </Button>
              </div>
            </CardHeader>

            <CardContent className="p-0">
              <div className={`${styles.previewSurface} overflow-hidden rounded-xl`}>
                <ScrollArea className="h-90 sm:h-115">
                  <MarkdownPreview content={generated.content} />
                </ScrollArea>
              </div>
            </CardContent>

            {!isEmbed ? (
              <>
                <div className={`${styles.ctaStrip} flex flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-3 text-sm leading-snug`}>
                  <span>Want Claude Code, Codex &amp; teammates in one live room?</span>
                  <Link href="/download" className="inline-flex items-center gap-1.5 font-semibold whitespace-nowrap underline underline-offset-4 transition-opacity hover:opacity-75 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                    Connect your local agents free on Alook
                    <ArrowRight className="size-3.5" aria-hidden="true" />
                  </Link>
                </div>

                <details className={`${styles.previewSurface} overflow-hidden rounded-xl`}>
                  <summary className={`${styles.embedSummary} flex cursor-pointer list-none items-center justify-between gap-3 px-3.5 py-2.5 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring`}>
                    <span className="inline-flex items-center gap-2">
                      <Code2Icon className="size-4" aria-hidden="true" />
                      <span>Embed this free generator (&lt;iframe&gt;)</span>
                    </span>
                    <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" />
                  </summary>
                  <div className="flex flex-col gap-2.5 border-t border-border px-3.5 py-3">
                    <pre className="m-0 rounded-lg bg-muted px-3 py-2.5 font-mono text-xs leading-normal wrap-break-word whitespace-pre-wrap" data-testid="agents-md-embed-snippet">
                      <code>{EMBED_SNIPPET}</code>
                    </pre>
                    <div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={async () => {
                          if (await copyTextToClipboard(EMBED_SNIPPET)) setCopiedState("embed")
                        }}
                      >
                        {copiedState === "embed" ? <><Check className="size-3.5" aria-hidden="true" />Embed code copied</> : <><Copy className="size-3.5" aria-hidden="true" />Copy embed code</>}
                      </Button>
                    </div>
                  </div>
                </details>
              </>
            ) : null}
          </Card>
        </div>
      </div>
    </section>
  )
}

export function AgentsMdGeneratorPageShell({
  header,
  hero,
  guide,
  footer,
}: {
  header: ReactNode
  hero: ReactNode
  guide: ReactNode
  footer: ReactNode
}) {
  const isEmbed = useEmbedMode()

  if (isEmbed) {
    return (
      <div className={`landing ${technostalgia.theme} ${landing.page} ${styles.embedPage} p-4`} data-embed-mode="true">
        <div className="mx-auto mb-3 flex w-full max-w-295 flex-wrap items-center justify-between gap-2">
          <span className="font-heading text-base font-semibold">AGENTS.md &amp; CLAUDE.md Generator</span>
          <a href={AGENTS_MD_TOOL_URL} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs font-medium underline underline-offset-4 transition-opacity hover:opacity-75">
            Open full guide
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </a>
        </div>
        <main className="flex-1"><AgentsMdGeneratorWorkbench isEmbed /></main>
        <footer className="mx-auto flex w-full max-w-295 flex-wrap items-center justify-between gap-2 border-t border-border pt-2 text-xs text-muted-foreground">
          <span>Zero-login Markdown export</span>
          <a href={AGENTS_MD_TOOL_URL} target="_blank" rel="noopener noreferrer" className="font-medium text-foreground underline underline-offset-4 transition-opacity hover:opacity-75">
            Powered by Alook AGENTS.md Generator
          </a>
        </footer>
      </div>
    )
  }

  return (
    <div className={`landing ${technostalgia.theme} ${landing.page} ${styles.page}`}>
      {header}
      <main className="flex-1">
        {hero}
        <AgentsMdGeneratorWorkbench isEmbed={false} />
        {guide}
      </main>
      {footer}
    </div>
  )
}

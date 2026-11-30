"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { PromptCopyPreview } from "@/components/ui/prompt-copy-preview"

const setupPrompt = "Read https://alook.ai/agent.md and help me configure Alook Automation. Ask what I want to automate, guide me through choosing access-code permissions and limits, then help me configure the code locally and run the right CLI commands."

export function AutomationSetupPrompt() {
  const [copyState, setCopyState] = useAtom(useCreateAtom<"idle" | "copied" | "error">("idle"))
  return <section className="space-y-3" data-testid="automation-setup-prompt">
    <div className="space-y-1">
      <h2 className="text-sm font-medium text-foreground">Set up with an AI agent</h2>
      <p className="text-xs leading-5 text-muted-foreground">Copy this prompt into your AI agent to choose permissions and configure the access code safely.</p>
    </div>
    <PromptCopyPreview value={setupPrompt} label="Automation setup prompt" copied={copyState === "copied"} onCopy={async () => {
        try { await navigator.clipboard.writeText(setupPrompt); setCopyState("copied") }
        catch { setCopyState("error") }
      }} />
    <span role="status" className={copyState === "error" ? "block text-xs leading-5 text-muted-foreground" : "sr-only"}>{copyState === "copied" ? "Prompt copied" : copyState === "error" ? "Copy failed. Select the prompt and copy it manually." : ""}</span>
  </section>
}

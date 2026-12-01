"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { PromptCopyPreview } from "@/components/ui/prompt-copy-preview"

const setupPrompt = "Read https://teams.ameyacloud.workers.dev/agent.md and help me configure AmeyaTeams Automation. Ask what I want to automate, guide me through choosing access-code permissions and limits, then help me configure the code locally and run the right CLI commands."

export function AutomationSetupPrompt() {
  const [copyState, setCopyState] = useAtom(useCreateAtom<"idle" | "copied" | "error">("idle"))
  return <div className="space-y-3 border-t border-border pt-6" data-testid="automation-setup-prompt">
    <p className="text-xs leading-5 text-muted-foreground">Copy this prompt and paste it into any agent to set up Automation.</p>
    <PromptCopyPreview value={setupPrompt} label="Automation setup prompt" copied={copyState === "copied"} onCopy={async () => {
        try { await navigator.clipboard.writeText(setupPrompt); setCopyState("copied") }
        catch { setCopyState("error") }
      }} />
    <span role="status" className={copyState === "error" ? "block text-xs leading-5 text-muted-foreground" : "sr-only"}>{copyState === "copied" ? "Prompt copied" : copyState === "error" ? "Copy failed. Select the prompt and copy it manually." : ""}</span>
  </div>
}

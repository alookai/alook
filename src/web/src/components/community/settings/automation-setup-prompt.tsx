"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { ChevronDown } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { PromptCopyPreview } from "@/components/ui/prompt-copy-preview"
import { copyTextToClipboard } from "@/lib/clipboard"

const setupPrompt = "Read https://alook.ai/agent.md and help me set up Alook Automation. Ask what I want to automate, help me choose permissions and limits, and walk me through connecting it on my computer."

export function AutomationSetupPrompt() {
  const [open, setOpen] = useAtom(useCreateAtom(false))
  const [copyState, setCopyState] = useAtom(useCreateAtom<"idle" | "copied" | "error">("idle"))
  return (
    <section className="space-y-3" data-testid="automation-setup-prompt">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-expanded={open}
        aria-controls="automation-setup-prompt-panel"
        onClick={() => setOpen(!open)}
        className="-ml-2 h-11 w-fit justify-start gap-2 px-2 text-sm text-muted-foreground hover:text-foreground sm:h-8"
      >
        <ChevronDown
          aria-hidden="true"
          className={`size-4 shrink-0 transition-transform duration-150 motion-reduce:transition-none ${open ? "rotate-0" : "-rotate-90"}`}
        />
        Set up with an AI agent
      </Button>
      {open ? (
        <div id="automation-setup-prompt-panel" className="space-y-2.5">
          <p className="text-xs leading-5 text-muted-foreground">
            Paste this into your AI agent so it can pick permissions and finish setup on your computer.
          </p>
          <PromptCopyPreview
            value={setupPrompt}
            label="Automation setup prompt"
            copied={copyState === "copied"}
            onCopy={async () => {
              try {
                await copyTextToClipboard(setupPrompt)
                setCopyState("copied")
              } catch {
                setCopyState("error")
              }
            }}
          />
          <span
            role="status"
            className={copyState === "error" ? "block text-xs leading-5 text-muted-foreground" : "sr-only"}
          >
            {copyState === "copied" ? "Prompt copied" : copyState === "error" ? "Copy failed. Select the prompt and copy it manually." : ""}
          </span>
        </div>
      ) : null}
    </section>
  )
}

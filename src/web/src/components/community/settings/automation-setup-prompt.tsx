"use client"

import { common_prompt_copied } from "#paraglide/messages/common_prompt_copied"
import {
  community_settings_automation_prompt_copy_failed,
} from "#paraglide/messages/community_settings_automation_prompt_copy_failed"
import {
  community_settings_automation_setup_prompt_desc,
} from "#paraglide/messages/community_settings_automation_setup_prompt_desc"
import { community_settings_automation_setup_prompt_label } from "#paraglide/messages/community_settings_automation_setup_prompt_label"
import {
  community_settings_automation_setup_prompt_text,
} from "#paraglide/messages/community_settings_automation_setup_prompt_text"
import { community_settings_automation_setup_prompt_toggle } from "#paraglide/messages/community_settings_automation_setup_prompt_toggle"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { ChevronDown } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { PromptCopyPreview } from "@/components/ui/prompt-copy-preview"
import { copyTextToClipboard } from "@/lib/clipboard"

export function AutomationSetupPrompt() {
  const [open, setOpen] = useAtom(useCreateAtom(false))
  const [copyState, setCopyState] = useAtom(useCreateAtom<"idle" | "copied" | "error">("idle"))
  const setupPrompt = community_settings_automation_setup_prompt_text()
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
        <span>{community_settings_automation_setup_prompt_toggle()}</span>
      </Button>
      {open ? (
        <div id="automation-setup-prompt-panel" className="space-y-2.5">
          <p className="text-xs leading-5 text-muted-foreground">
            {community_settings_automation_setup_prompt_desc()}
          </p>
          <PromptCopyPreview
            value={setupPrompt}
            label={community_settings_automation_setup_prompt_label()}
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
            {copyState === "copied"
              ? common_prompt_copied()
              : copyState === "error"
                ? community_settings_automation_prompt_copy_failed()
                : ""}
          </span>
        </div>
      ) : null}
    </section>
  )
}

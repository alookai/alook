"use client"

import * as m from "#paraglide/messages"
import { Check, Copy, Terminal } from "lucide-react"
import { useTransientState } from "@/hooks/use-transient-state"
import { copyTextToClipboard } from "@/lib/clipboard"
import styles from "./security.module.css"

export function CopyCommandBar({
  command,
  hint,
}: {
  command: string
  hint: string
}) {
  const [copiedState, setCopiedState] = useTransientState<boolean>(1800)
  const copied = copiedState === true

  const handleCopy = async () => {
    try {
      await copyTextToClipboard(command)
      setCopiedState(true)
    } catch {
      setCopiedState(null)
    }
  }

  return (
    <div className={styles.commandBar}>
      <div className={styles.commandMeta}>
        <span className={styles.commandPrompt}>
          <Terminal className="size-4 shrink-0" aria-hidden="true" />
          <code>{command}</code>
        </span>
        <span className={styles.commandHint}>{hint}</span>
      </div>
      <button
        type="button"
        onClick={handleCopy}
        className={styles.copyButton}
        data-copied={copied ? "true" : undefined}
        aria-label={
          copied ? m.security_cmd_copied_aria() : m.security_cmd_copy_aria({ command })
        }
      >
        {copied ? (
          <>
            <Check className="size-3.5" aria-hidden="true" />
            <span>{m.common_state_copied()}</span>
          </>
        ) : (
          <>
            <Copy className="size-3.5" aria-hidden="true" />
            <span>{m.common_action_copy()}</span>
          </>
        )}
      </button>
    </div>
  )
}

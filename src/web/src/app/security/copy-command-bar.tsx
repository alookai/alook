"use client"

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
        aria-label={copied ? "Command copied" : `Copy ${command}`}
      >
        {copied ? (
          <>
            <Check className="size-3.5" aria-hidden="true" />
            <span>Copied</span>
          </>
        ) : (
          <>
            <Copy className="size-3.5" aria-hidden="true" />
            <span>Copy</span>
          </>
        )}
      </button>
    </div>
  )
}

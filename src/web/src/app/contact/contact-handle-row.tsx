"use client"

import * as m from "#paraglide/messages"
import Image from "next/image"
import { Check, Copy } from "lucide-react"
import { useTransientState } from "@/hooks/use-transient-state"
import { trackContactHandleCopied } from "@/lib/analytics"
import { copyTextToClipboard } from "@/lib/clipboard"
import styles from "./contact.module.css"

export function ContactHandleRow({
  label,
  handle,
}: {
  label: string
  handle: string
}) {
  const [copiedState, setCopiedState] = useTransientState<boolean>(1800)
  const copied = copiedState === true

  const handleCopy = async () => {
    try {
      await copyTextToClipboard(handle)
      setCopiedState(true)
      trackContactHandleCopied("alook_handle")
    } catch {
      setCopiedState(null)
    }
  }

  const copiedLabel = m.contact_alook_copied_aria({ handle })

  return (
    <>
      <button
        type="button"
        onClick={() => {
          void handleCopy()
        }}
        className={`${styles.contact} ${styles.contactButton}`}
        data-copied={copied ? "true" : undefined}
        aria-label={copied ? copiedLabel : m.contact_alook_copy_aria({ handle })}
      >
        <span className={styles.label}>
          <Image src="/favicon.ico" alt="" width={16} height={16} />
          <span translate="no">{label}</span>
        </span>
        <span className={styles.valueRow}>
          <span className={styles.value} translate="no">{handle}</span>
          {copied ? (
            <span className={styles.copiedHint} aria-hidden="true">
              {m.common_state_copied()}
            </span>
          ) : null}
        </span>
        <span className={styles.arrowKeycap} aria-hidden="true">
          {copied ? <Check size={15} /> : <Copy size={15} />}
        </span>
      </button>
      <span className="sr-only" role="status">{copied ? copiedLabel : ""}</span>
    </>
  )
}

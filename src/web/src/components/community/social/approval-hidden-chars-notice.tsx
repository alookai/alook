"use client"

import {
  community_social_approval_hidden_chars_notice,
} from "#paraglide/messages/community_social_approval_hidden_chars_notice"
import { formatApprovalSafeText } from "@alook/shared/approval-safe-text"
import { Alert } from "@/components/ui/alert"
import { tid } from "@/lib/community/testids"

export interface ApprovalTextFormatter {
  format: (value: string) => string
  inspect: (value: string | null | undefined) => void
  readonly hasHiddenChars: boolean
}

export function createApprovalTextFormatter(): ApprovalTextFormatter {
  let hasHiddenChars = false
  return {
    format(value: string): string {
      const result = formatApprovalSafeText(value)
      if (result.hasHiddenChars) hasHiddenChars = true
      return result.text
    },
    inspect(value: string | null | undefined): void {
      if (value && formatApprovalSafeText(value).hasHiddenChars) {
        hasHiddenChars = true
      }
    },
    get hasHiddenChars(): boolean {
      return hasHiddenChars
    },
  }
}

export function ApprovalHiddenCharsNotice({
  visible,
  className,
}: {
  visible: boolean
  className?: string
}) {
  if (!visible) return null
  return (
    <Alert
      variant="default"
      compact
      role="note"
      data-testid={tid.approvalHiddenCharsNotice}
      className={className}
    >
      {community_social_approval_hidden_chars_notice()}
    </Alert>
  )
}

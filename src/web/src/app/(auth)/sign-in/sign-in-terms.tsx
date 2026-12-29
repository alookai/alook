"use client"

import * as m from "#paraglide/messages"
import { handleMessageExternalLinkClick } from "@/components/community/messages/markdown/message-external-link"

export function SignInTermsNotice() {
  const linkClass =
    "rounded-xs underline underline-offset-3 transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"

  return (
    <p
      className="mt-4 text-left text-xs leading-relaxed text-muted-foreground"
      data-testid="sign-in-terms"
    >
      {m.auth_terms_prefix()}
      <a
        href="/terms"
        target="_blank"
        rel="noopener noreferrer"
        className={linkClass}
        onClick={(event) => {
          void handleMessageExternalLinkClick(event, event.currentTarget.href)
        }}
      >
        {m.legal_terms_title()}
      </a>
      {" "}
      {m.common_and()}
      {" "}
      <a
        href="/privacy"
        target="_blank"
        rel="noopener noreferrer"
        className={linkClass}
        onClick={(event) => {
          void handleMessageExternalLinkClick(event, event.currentTarget.href)
        }}
      >
        {m.legal_privacy_title()}
      </a>
      {"."}
    </p>
  )
}

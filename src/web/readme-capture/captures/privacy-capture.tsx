"use client"

import type { PiiPlugin } from "@alook/shared"
import { BotPiiList } from "@/components/community/bots/bot-pii-list"
import { BotPiiPlayground } from "@/components/community/bots/bot-pii-playground"
import { Button } from "@/components/ui/button"

const ignore = () => {}

const PII_PLUGINS: PiiPlugin[] = [
  { id: "builtin.secrets", name: "Keys", description: "Blocks API keys, tokens, and passwords locally.", enabled: true },
  { id: "builtin.emails", name: "Email addresses", description: "Blocks personal and work email addresses.", enabled: true },
  { id: "builtin.ids", name: "ID numbers", description: "Blocks national IDs, SSN, and tax numbers.", enabled: true },
  { id: "builtin.phones", name: "Phone numbers", description: "Blocks local and international phone numbers.", enabled: true },
  { id: "builtin.bank-cards", name: "Bank cards", description: "Blocks payment card numbers.", enabled: true },
]

const BLOCKED_DRAFT = "Preview ready. Send notes to alex@example.com or use token DEMO_API_TOKEN_PLACEHOLDER_0000."

export function PrivacyCapture() {
  return (
    <>
      <section id="capture-privacy" className="feature-canvas privacy-canvas capture-static">
        <div className="tn-window privacy-window">
          <div className="flex size-full flex-col bg-background p-7">
            <header className="mb-5 flex items-start justify-between gap-4 border-b border-border/60 pb-4">
              <div>
                <div className="flex items-center gap-2.5">
                  <span className="font-heading text-2xl font-semibold leading-tight tracking-tight text-foreground">
                    Privacy Filters
                  </span>
                  <span className="rounded-full bg-muted px-2.5 py-0.5 font-mono text-[11px] font-medium text-muted-foreground">
                    Alli · Local only
                  </span>
                </div>
                <p className="mt-1 text-sm text-muted-foreground">
                  Checks outgoing messages, files, and images on your computer before leaving for Alook.
                </p>
              </div>
              <Button size="sm" className="h-9 rounded-lg px-4 text-xs font-semibold">
                Add custom filter
              </Button>
            </header>
            <div className="min-h-0 flex-1 overflow-hidden">
              <BotPiiList
                botName="Alli"
                plugins={PII_PLUGINS}
                pending={false}
                onStartPreset={ignore}
                onSetEnabled={ignore}
                onDelete={async () => true}
              />
            </div>
          </div>
        </div>

        <div className="tn-sticker privacy-playground">
          <BotPiiPlayground
            value={BLOCKED_DRAFT}
            onValueChange={ignore}
            result={BLOCKED_DRAFT}
            triggeredFilters={[
              { id: "builtin.secrets", name: "Keys" },
              { id: "builtin.emails", name: "Email addresses" },
            ]}
            enabledFilterCount={5}
            pending={false}
            onRun={ignore}
          />
        </div>
      </section>

      <style jsx global>{`
        .privacy-window {
          position: absolute;
          top: 30px;
          left: 32px;
          width: 820px;
          height: 646px;
        }

        .privacy-playground {
          position: absolute;
          z-index: 4;
          right: 28px;
          bottom: 32px;
          width: 472px;
          padding: 16px;
          transform: rotate(-1.1deg);
        }
      `}</style>
    </>
  )
}

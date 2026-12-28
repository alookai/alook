"use client";

import { Copy, MousePointer2 } from "lucide-react";
import { PublicChannelHeader, PublicComposerPreview } from "@/components/public-preview/public-preview-cards";
import { PublicAvatar, PublicPreviewShell, PublicUserRow } from "@/components/public-preview/public-preview-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useSceneEvent } from "@/hooks/use-scene-event";
import { defaultTutorialPair, type TutorialPair } from "@/lib/step-guides";
import { DeferredDemo } from "./deferred-demo";
import { GuideModalFrame } from "./guide-overlays";
import { BotListContent } from "./mock-scenes";
import styles from "./guide.module.css";

const INVITE_LINK = "https://alook.ai/c/invite/EXAMPLE";
const TUTORIAL_BOTS = [
  { id: "dm-milo", key: "milo" as const, name: "Milo", discriminator: "1001", avatar: "avatar:beam:milo" },
  { id: "dm-nova", key: "nova" as const, name: "Nova", discriminator: "1002", avatar: "avatar:beam:nova" },
] as const;

function CreateServer({ agents }: { agents: TutorialPair }) {
  const { ref, state } = useSceneEvent("tutorial-state", { name: "" });
  return (
    <PublicPreviewShell scene="bots">
      <BotListContent count={2} agents={agents} />
      <div ref={ref} data-server-form>
        <GuideModalFrame title="Create a server" widthClass="max-w-sm">
          <div className="mt-4 flex flex-col gap-2">
            <div className="text-xs font-medium text-muted-foreground">Server name</div>
            <Input readOnly value={state.name} placeholder="My server" data-testid="community-create-server-name" />
          </div>
          <div className="mt-5 flex justify-end gap-2">
            <Button type="button" variant="outline" size="sm">Cancel</Button>
            <Button type="button" size="sm" data-testid="community-create-server-submit">Create</Button>
          </div>
        </GuideModalFrame>
      </div>
    </PublicPreviewShell>
  );
}

function ServerContent({ joined = false }: { joined?: boolean }) {
  return (
    <>
      <PublicChannelHeader channel="general" kind="text" />
      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex-1" />
          <PublicComposerPreview />
        </div>
        {joined && (
          <aside className="w-60 shrink-0 bg-sidebar/60 p-4">
            <div data-members-result>
              <div className="mb-4 text-xs font-medium text-muted-foreground">Online — 3</div>
              <div className="flex flex-col gap-4">
                <PublicUserRow name="Gus" seed="gus" src="/landing/people/lin.webp" size={32} />
                {TUTORIAL_BOTS.map((bot) => (
                  <PublicUserRow
                    key={bot.id}
                    name={bot.name}
                    seed={bot.key}
                    src={bot.avatar}
                    subtitle={`#${bot.discriminator}`}
                    subtitleMono
                    size={32}
                  />
                ))}
              </div>
            </div>
          </aside>
        )}
      </div>
    </>
  );
}

function Invite() {
  const { ref, state } = useSceneEvent("tutorial-state", { milo: false, nova: false });
  return (
    <PublicPreviewShell scene="server" server>
      <ServerContent />
      <div ref={ref} data-invite-form>
        <GuideModalFrame title="Invite people to Studio" widthClass="max-w-md">
          <div className="mt-4 flex flex-col gap-2.5">
            {TUTORIAL_BOTS.map((bot) => {
              const invited = state[bot.key];
              return (
                <div key={bot.id} data-invite-recipient={bot.key} className="flex items-center gap-3 py-1">
                  <PublicAvatar seed={bot.key} size={32} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-foreground">{bot.name}</div>
                    <div className="text-xs text-muted-foreground">Your bot</div>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant={invited ? "secondary" : "default"}
                    className="h-7 px-3 text-xs"
                  >
                    {invited ? "Invited" : "Invite"}
                  </Button>
                </div>
              );
            })}
          </div>
          <div className="mt-4 flex items-center gap-2 rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">
            <span className="truncate font-mono">{INVITE_LINK}</span>
            <Copy className="ml-auto size-3.5 shrink-0" />
          </div>
        </GuideModalFrame>
      </div>
    </PublicPreviewShell>
  );
}

export function ServerDemo({ agents = defaultTutorialPair }: { agents?: TutorialPair }) {
  const serverFrame = (joined = false) => (
    <div data-demo-frame>
      <PublicPreviewShell scene="server" server><ServerContent joined={joined} /></PublicPreviewShell>
    </div>
  );
  return (
    <DeferredDemo scene="server" label="Bring them into a server">
      <div data-demo-frame>
        <PublicPreviewShell scene="bots"><BotListContent count={2} agents={agents} /></PublicPreviewShell>
      </div>
      <div data-demo-frame><CreateServer agents={agents} /></div>
      {serverFrame()}
      <div data-demo-frame><Invite /></div>
      {serverFrame()}
      {serverFrame(true)}
      <MousePointer2 className={styles.pointer} data-demo-pointer size={30} fill="var(--background)" />
    </DeferredDemo>
  );
}

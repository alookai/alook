"use client";

import { tutorialTask } from "./example-data";

import { useLayoutEffect, useRef, useState } from "react";
import { MousePointer2 } from "lucide-react";
import { ChannelHeader } from "@/components/community/channels/channel-header";
import { MentionRow } from "@/components/community/messages/composer/composer-suggestion-popups";
import { Message } from "@/components/community/messages/message";
import { type MentionItem } from "@/lib/community/messages/mention-extension";
import { CommunityPreviewProfileOwner } from "@/stores/community/profile-preview";
import type { CommunityProfile } from "@/lib/community/models/people";
import type { RenderMsg } from "@/lib/community/models/message";
import { TutorialServerShell } from "./server-demo";
import { ComposerPreview } from "@/components/community/messages/composer/composer-preview";
import { DeferredDemo } from "./deferred-demo";
import styles from "./guide.module.css";

const ignore = () => {};
const mentionItems = (names: readonly string[]): MentionItem[] => names.map((name, index) => ({ kind: "member", id: `tutorial-${name.toLowerCase()}`, userId: `tutorial-${name.toLowerCase()}`, label: `${name}#100${index + 1}`, name, discriminator: `100${index + 1}`, avatar: `avatar:beam:${name.toLowerCase()}`, status: "online" }));
const defaultBots = ["Milo", "Nova"] as const;
const profiles = new Map<string, CommunityProfile>([
  ["shelly", { id: "shelly", name: "Shelly", avatar: "/landing/people/alex.webp" }],
  ["gus", { id: "gus", name: "Gus", avatar: "/landing/people/lin.webp" }],
  ["milo", { id: "milo", name: "Milo", avatar: "avatar:beam:milo" }],
  ["nova", { id: "nova", name: "Nova", avatar: "avatar:beam:nova" }],
]);
const introMessages: readonly RenderMsg[] = [
  { id: "tutorial-intro-1", type: "chat", authorId: "shelly", authorName: "Shelly", authorAvatar: "/landing/people/alex.webp", content: "Welcome to #general — our teammates and clients can check updates and ask both AI agents right from their browser.", createdAt: "2026-10-28T03:56:00.000Z", seq: 1, grouped: false },
];
const sentMessage = (task: string, bots: readonly MentionItem[]): RenderMsg => ({ id: "tutorial-sent-message", type: "chat", authorId: "gus", authorName: "Gus", authorAvatar: "/landing/people/lin.webp", content: `${bots.map((bot) => `@${bot.label}`).join(" ")} ${task}`, createdAt: "2026-10-28T04:00:00.000Z", seq: 2, grouped: false });
const replyMessages = (bots: readonly MentionItem[]): readonly RenderMsg[] => {
  const first = bots[0];
  const second = bots[1];
  const replies: RenderMsg[] = [];
  if (first?.kind === "member") {
    replies.push({ id: "tutorial-reply-1", type: "chat", authorId: first.name.toLowerCase(), authorName: first.name, authorAvatar: first.avatar ?? undefined, content: "I’ll draft the proposal and check our local repo first, then tag the second agent for review.", createdAt: "2026-10-28T04:01:00.000Z", seq: 3, grouped: false });
  }
  if (second?.kind === "member") {
    replies.push({ id: "tutorial-reply-2", type: "chat", authorId: second.name.toLowerCase(), authorName: second.name, authorAvatar: second.avatar ?? undefined, content: "Sounds good — I’ll review edge cases and post a plain-English summary here so everyone can approve.", createdAt: "2026-10-28T04:02:00.000Z", seq: 4, grouped: false });
  }
  return replies;
};
type DraftState = { mentions: number; text: string; popup: number };

function MessageChannel({ sent = false, task, names, channel }: { sent?: boolean; task: string; names: readonly string[]; channel: string }) {
  const bots = mentionItems(names);
  const root = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState<DraftState>({ mentions: 0, text: "", popup: -1 });
  useLayoutEffect(() => {
    const element = root.current!;
    const update = (event: Event) => setDraft(value => ({ ...value, ...(event as CustomEvent).detail }));
    element.addEventListener("tutorial-draft", update);
    return () => element.removeEventListener("tutorial-draft", update);
  }, []);
  const hasText = draft.mentions > 0 || Boolean(draft.text);
  return <TutorialServerShell server><CommunityPreviewProfileOwner profiles={profiles}>
    <ChannelHeader channel={channel} kind="text" rightPanel={null} onToggle={ignore} />
    <div ref={root} data-message-channel data-message-task={task} data-message-channel-name={channel} className="flex min-h-0 flex-1 flex-col justify-end">
      <div className="px-4 pb-2">{introMessages.map((m) => <Message key={m.id} m={m} onOpenThread={ignore} />)}</div>
      {sent && <div className={styles.messageResult} data-message-result><Message m={sentMessage(task, bots)} onOpenThread={ignore} />{replyMessages(bots).map((m) => <Message key={m.id} m={m} onOpenThread={ignore} />)}</div>}
      <div className={styles.messageComposer} data-message-composer data-tutorial-panel>
        {bots.map((bot, index) => <div key={bot.id} data-mention-choice={index} data-mention-name={bot.label.replace(/#\d+$/, "")} className={styles.mentionMenu} style={{ visibility: draft.popup === index ? "visible" : "hidden" }}><MentionRow item={bot} selected showMembersHeader={false} onSelect={ignore} /></div>)}
        <ComposerPreview hasText={hasText}>
          <div className="min-h-6 text-base chat-input-line-height" data-tutorial-editor>
            {!hasText && <span className="text-muted-foreground">Message /{channel}</span>}
            {bots.slice(0, draft.mentions).map(bot => <span key={bot.id}><span className="mention-highlight">@{bot.label.replace(/#\d+$/, "")}</span>{" "}</span>)}
            <span data-draft-text>{draft.text}</span>{hasText && <span className={styles.textCaret} data-message-caret />}
          </div>
        </ComposerPreview>
      </div>
    </div>
  </CommunityPreviewProfileOwner></TutorialServerShell>;
}

export function MessageDemo({ task = tutorialTask, label = "Send your first message", bots = defaultBots, channel = "general" }: { task?: string; label?: string; bots?: readonly string[]; channel?: string }) {
  return <DeferredDemo scene="message" label={label}>
    <div data-demo-frame data-motion-center-y><MessageChannel task={task} names={bots} channel={channel} /></div>
    <div data-demo-frame data-motion-center-y><MessageChannel sent task={task} names={bots} channel={channel} /></div>
    <MousePointer2 className={styles.pointer} data-demo-pointer size={30} fill="var(--background)" />
  </DeferredDemo>;
}

"use client";

import { MousePointer2 } from "lucide-react";
import {
  PublicChannelHeader, PublicMessageRow, type PreviewMessage,
} from "@/components/public-preview/public-preview-cards";
import { PublicPreviewShell } from "@/components/public-preview/public-preview-shell";
import { useSceneEvent } from "@/hooks/use-scene-event";
import { tutorialTask } from "./example-data";
import { DeferredDemo } from "./deferred-demo";
import { GuideMentionComposer, type GuideMentionChoice } from "./guide-overlays";
import styles from "./guide.module.css";

const defaultBots = ["Milo", "Nova"] as const;

const mentionItems = (names: readonly string[]): GuideMentionChoice[] =>
  names.map((name, index) => ({
    id: `tutorial-${name.toLowerCase()}`,
    name,
    discriminator: `100${index + 1}`,
    avatar: `avatar:beam:${name.toLowerCase()}`,
    label: `${name}#100${index + 1}`,
  }));

const INTRO_MESSAGE: PreviewMessage = {
  id: "tutorial-intro-1",
  authorId: "shelly",
  authorName: "Shelly",
  authorAvatar: "/landing/people/alex.webp",
  content:
    "Welcome to #general — our teammates and clients can check updates and ask both AI agents " +
    "right from their browser.",
  createdAt: "2026-10-28T03:56:00.000Z",
};

const REPLY_COPY = [
  "I’ll draft the proposal and check our local repo first, then tag the second agent for review.",
  "Sounds good — I’ll review edge cases and post a plain-English summary here so everyone can approve.",
] as const;

function MessageChannel({
  sent = false,
  task,
  names,
  channel,
}: {
  sent?: boolean;
  task: string;
  names: readonly string[];
  channel: string;
}) {
  const bots = mentionItems(names);
  const { ref, state } = useSceneEvent("tutorial-draft", { mentions: 0, text: "", popup: -1 });
  const sentRow: PreviewMessage = {
    id: "tutorial-sent-message",
    authorId: "gus",
    authorName: "Gus",
    authorAvatar: "/landing/people/lin.webp",
    content: `${bots.map((bot) => `@${bot.label}`).join(" ")} ${task}`,
    createdAt: "2026-10-28T04:00:00.000Z",
  };
  return (
    <PublicPreviewShell scene="server" server>
      <PublicChannelHeader channel={channel} kind="text" />
      <div
        ref={ref}
        data-message-channel
        data-message-task={task}
        data-message-channel-name={channel}
        className="flex min-h-0 flex-1 flex-col justify-end"
      >
        <div className={`${styles.messageResult} mb-0 pb-2`}>
          <PublicMessageRow message={INTRO_MESSAGE} />
        </div>
        {sent && (
          <div className={styles.messageResult} data-message-result>
            <PublicMessageRow message={sentRow} />
            {bots.slice(0, 2).map((bot, idx) => (
              <PublicMessageRow
                key={bot.id}
                message={{
                  id: `tutorial-reply-${idx + 1}`,
                  authorId: bot.name.toLowerCase(),
                  authorName: bot.name,
                  authorAvatar: bot.avatar,
                  content: REPLY_COPY[idx]!,
                  createdAt: `2026-10-28T04:0${idx + 1}:00.000Z`,
                }}
              />
            ))}
          </div>
        )}
        <GuideMentionComposer
          className={styles.messageComposer}
          channel={channel}
          items={bots}
          draft={state}
          tagNames
        />
      </div>
    </PublicPreviewShell>
  );
}

export function MessageDemo({
  task = tutorialTask,
  label = "Send your first message",
  bots = defaultBots,
  channel = "general",
}: {
  task?: string;
  label?: string;
  bots?: readonly string[];
  channel?: string;
}) {
  return (
    <DeferredDemo scene="message" label={label}>
      <div data-demo-frame><MessageChannel task={task} names={bots} channel={channel} /></div>
      <div data-demo-frame><MessageChannel sent task={task} names={bots} channel={channel} /></div>
      <MousePointer2 className={styles.pointer} data-demo-pointer size={30} fill="var(--background)" />
    </DeferredDemo>
  );
}

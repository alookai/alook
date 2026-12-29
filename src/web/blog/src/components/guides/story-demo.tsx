"use client";

import type { CSSProperties } from "react";
import { MousePointer2 } from "lucide-react";
import {
  PublicChannelHeader, PublicForumView, PublicMachineCard, PublicMessageRow, type PreviewForumPost,
  type PreviewMessage,
} from "@/components/public-preview/public-preview-cards";
import { PublicPreviewShell, type PreviewChannelCategory } from "@/components/public-preview/public-preview-shell";
import { useSceneEvent } from "@/hooks/use-scene-event";
import { DeferredDemo } from "./deferred-demo";
import { GuideMentionComposer, type GuideMentionChoice } from "./guide-overlays";
import styles from "./guide.module.css";

type StoryImage = { url: string; name: string; width: number; height: number };
export type StoryStep =
  | { send: string; mentions?: readonly string[]; text: string }
  | { post: string; mentions?: readonly string[]; text: string; image?: StoryImage };
export type StoryMachine = {
  name: string;
  hostname: string;
  platform: "darwin" | "win32" | "linux";
  runtimes: readonly string[];
};
export type StoryForumPost = { title: string; author: string; preview: string; tags?: readonly string[] };
type StoryBase = { channel: string; channels: readonly string[]; steps: readonly StoryStep[] };
type StoryState = {
  shown: number;
  typing: string | null;
  mentions: number;
  text: string;
  popup: number;
  posted: boolean;
};

const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
const authorOf = (step: StoryStep) => ("send" in step ? step.send : step.post);

function people(steps: readonly StoryStep[]): GuideMentionChoice[] {
  const names = [...new Set(steps.flatMap((step) => [authorOf(step), ...(step.mentions ?? [])]))];
  return names.map((name, i) => {
    const discriminator = `30${String(i + 1).padStart(2, "0")}`;
    return {
      id: `story-${slug(name)}`,
      name,
      discriminator,
      avatar: `avatar:beam:${slug(name)}`,
      label: `${name}#${discriminator}`,
    };
  });
}

function buildMessages(steps: readonly StoryStep[], roster: readonly GuideMentionChoice[]): PreviewMessage[] {
  const byId = new Map(roster.map((p) => [p.id, p]));
  const start = Date.parse("2026-11-16T02:00:00.000Z");
  return steps.map((step, i) => {
    const person = byId.get(`story-${slug(authorOf(step))}`)!;
    const mentions = (step.mentions ?? []).map((n) => `@${byId.get(`story-${slug(n)}`)!.label} `).join("");
    return {
      id: `story-${i}`,
      authorId: person.id,
      authorName: person.name,
      authorAvatar: person.avatar,
      content: `${mentions}${step.text}`,
      image: "image" in step ? step.image : undefined,
      createdAt: new Date(start + i * 90_000).toISOString(),
      grouped: i > 0 && authorOf(steps[i - 1]) === authorOf(step),
    };
  });
}

function channelTree(channels: readonly string[], active: string, forum?: string): PreviewChannelCategory[] {
  return [
    {
      id: "story-public",
      name: "Public",
      channels: channels.map((name) => ({
        id: `story-${slug(name)}`,
        name,
        active: name === active,
        type: name === forum ? "forum" : "text",
      })),
    },
  ];
}

function toForumPost(
  post: StoryForumPost,
  author: GuideMentionChoice,
  index: number,
  participants: readonly GuideMentionChoice[],
): PreviewForumPost {
  return {
    id: `story-post-${index}`,
    title: post.title,
    preview: post.preview,
    authorName: author.name,
    tags: [...(post.tags ?? [])],
    participants: participants.map((p) => ({ id: p.id, avatar: p.avatar })),
    messageCount: participants.length + 2,
  };
}

function StoryForum(props: StoryBase & { post: StoryForumPost; earlier: readonly StoryForumPost[] }) {
  const { channel, channels, steps, post, earlier } = props;
  const { ref, state } = useSceneEvent("story-state", { posted: true });
  const roster = people([...steps, ...[post, ...earlier].map((e) => ({ post: e.author, text: "" }))]);
  const find = (name: string) => roster.find((p) => p.name === name)!;
  const activeAuthors = roster.filter((p) => steps.some((step) => authorOf(step) === p.name));
  const posts = [
    ...(state.posted ? [toForumPost(post, find(post.author), 0, activeAuthors)] : []),
    ...earlier.map((e, idx) => toForumPost(e, find(e.author), idx + 1, [find(e.author)])),
  ];
  const tags = [...new Set([post, ...earlier].flatMap((e) => e.tags ?? []))];
  return (
    <PublicPreviewShell scene="server" server channels={channelTree(channels, channel, channel)}>
      <PublicChannelHeader channel={channel} kind="forum" />
      <div ref={ref} data-story-forum className="flex min-h-0 flex-1 flex-col">
        <PublicForumView posts={posts} tags={tags} />
      </div>
    </PublicPreviewShell>
  );
}

function StoryChannel({ channel, channels, steps, title }: StoryBase & { title?: string }) {
  const { ref, state } = useSceneEvent<StoryState>("story-state", {
    shown: steps.length, typing: null, mentions: 0, text: "", popup: -1, posted: true,
  });
  const roster = people(steps);
  const sendStep = steps[state.shown];
  const draftMentions =
    sendStep && "send" in sendStep
      ? (sendStep.mentions ?? []).map((name) => roster.find((entry) => entry.name === name)!)
      : [];
  return (
    <PublicPreviewShell scene="server" server channels={channelTree(channels, channel, title ? channel : undefined)}>
      <PublicChannelHeader channel={title ?? channel} kind={title ? "thread" : "text"} />
      <div
        ref={ref}
        data-story-channel
        data-story-steps={JSON.stringify(steps)}
        className="flex min-h-0 flex-1 flex-col"
        style={{ "--story-row-padding": "8px", "--story-accessory-height": "32px" } as CSSProperties}
      >
        <div className={styles.storyMessages}>
          {buildMessages(steps, roster).map((message, idx) => (
            <div
              key={message.id}
              data-story-message={idx}
              data-visible={idx < state.shown}
              data-grouped={message.grouped}
              className={styles.storySlot}
            >
              <PublicMessageRow message={message} />
            </div>
          ))}
        </div>
        <div className={styles.storyTyping}>
          {state.typing && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="inline-flex gap-0.5" aria-hidden="true">
                <span className="size-1.5 rounded-full bg-muted-foreground/70" />
                <span className="size-1.5 rounded-full bg-muted-foreground/50" />
                <span className="size-1.5 rounded-full bg-muted-foreground/30" />
              </span>
              <span>{state.typing} is typing…</span>
            </div>
          )}
        </div>
        <GuideMentionComposer className={styles.storyComposer} channel={channel} items={draftMentions} draft={state} />
      </div>
    </PublicPreviewShell>
  );
}

export function StoryDemo({
  label,
  channel,
  channels = [channel],
  steps,
  forumPost,
  earlierPosts = [],
  openPost,
  machines,
}: {
  label: string;
  channel: string;
  channels?: readonly string[];
  steps: readonly StoryStep[];
  forumPost?: StoryForumPost;
  earlierPosts?: readonly StoryForumPost[];
  openPost?: string;
  machines?: readonly StoryMachine[];
}) {
  return (
    <DeferredDemo scene="story" label={label}>
      {machines && (
        <div data-demo-frame data-story-machines>
          <PublicPreviewShell scene="machine">
            <div className="flex flex-1 flex-col gap-6 p-6" data-story-machine-list>
              <header className="text-xl font-medium">Machines</header>
              <div className="grid gap-4">
                {machines.map((m, idx) => (
                  <PublicMachineCard
                    key={m.hostname || idx}
                    machine={{
                      id: `story-machine-${idx}`,
                      displayName: m.name,
                      hostname: m.hostname,
                      platform: m.platform,
                      runtimes: m.runtimes,
                    }}
                  />
                ))}
              </div>
            </div>
          </PublicPreviewShell>
        </div>
      )}
      {forumPost && (
        <div data-demo-frame data-story-list>
          <StoryForum channel={channel} channels={channels} steps={steps} post={forumPost} earlier={earlierPosts} />
        </div>
      )}
      <div data-demo-frame data-story-thread>
        <StoryChannel channel={channel} channels={channels} steps={steps} title={forumPost?.title ?? openPost} />
      </div>
      <MousePointer2 className={styles.pointer} data-demo-pointer size={30} fill="var(--background)" />
    </DeferredDemo>
  );
}

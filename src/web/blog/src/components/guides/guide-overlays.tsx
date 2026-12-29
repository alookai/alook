"use client";

import type { ReactNode } from "react";
import { ChevronDown, X } from "lucide-react";
import { requiresExplicitModel } from "@alook/shared/bot-model";
import { ProviderLogo } from "@/components/brand/provider-logo";
import { PublicComposerPreview } from "@/components/public-preview/public-preview-cards";
import { PublicAvatar, PublicOnlineBadge } from "@/components/public-preview/public-preview-shell";
import previewStyles from "@/components/public-preview/public-preview.module.css";
import { Input } from "@/components/ui/input";
import { runtimeLabel } from "@/lib/community/bots/runtime-label";
import type { TutorialPair, TutorialRuntime } from "@/lib/step-guides";
import { cn } from "@/lib/utils";
import styles from "./guide.module.css";

export type GuideMentionChoice = {
  id: string;
  name: string;
  discriminator: string;
  avatar?: string | null;
  label: string;
};

export type GuideBotFormState = {
  name: string;
  runtime: TutorialRuntime;
  model: string | null;
  modelOpen: boolean;
};

export function GuideMentionComposer({
  className,
  channel,
  items,
  draft,
  tagNames = false,
}: {
  className: string;
  channel: string;
  items: readonly GuideMentionChoice[];
  draft: { mentions: number; text: string; popup: number };
  tagNames?: boolean;
}) {
  const hasText = draft.mentions > 0 || Boolean(draft.text);
  return (
    <div className={className} data-message-composer data-tutorial-panel>
      {items.map((item, idx) => (
        <div
          key={item.id}
          data-mention-choice={idx}
          data-mention-name={tagNames ? item.name : undefined}
          className={styles.mentionMenu}
          style={{ visibility: draft.popup === idx ? "visible" : "hidden" }}
        >
          <div className="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm">
            <PublicAvatar src={item.avatar} seed={item.id} size={22} />
            <span className="truncate font-medium">{item.name}</span>
            <span className="ml-auto font-mono text-xs text-muted-foreground">#{item.discriminator}</span>
          </div>
        </div>
      ))}
      <PublicComposerPreview hasText={hasText}>
        <div className="min-h-6 text-base leading-6" data-tutorial-editor>
          {!hasText && <span className="text-muted-foreground">Message /{channel}</span>}
          {items.slice(0, draft.mentions).map((item) => (
            <span key={item.id}>
              <span className={cn("mention-highlight", previewStyles.mentionHighlight)}>@{item.name}</span>{" "}
            </span>
          ))}
          <span data-draft-text={tagNames ? "" : undefined}>{draft.text}</span>
          {hasText && <span className={styles.textCaret} data-message-caret={tagNames ? "" : undefined} />}
        </div>
      </PublicComposerPreview>
    </div>
  );
}

export function GuideBotFormFields({
  state,
  targetRuntime,
  agents,
  modelOption,
  machineName,
}: {
  state: GuideBotFormState;
  targetRuntime: TutorialRuntime;
  agents: TutorialPair;
  modelOption: string;
  machineName: string;
}) {
  const radioName = `tutorial-runtime-${targetRuntime}`;
  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center gap-3">
        <PublicAvatar seed={targetRuntime} size={44} />
        <div className="min-w-0 flex-1">
          <div className="mb-1 text-xs font-medium text-muted-foreground">Name</div>
          <Input readOnly value={state.name} placeholder="Name your bot" data-name-field="" />
        </div>
      </div>
      <div data-testid="bot-machine-picker" className="flex flex-col gap-2">
        <div className="text-xs font-medium text-muted-foreground">Machine</div>
        <label data-machine="" className="flex items-center justify-between rounded-lg bg-muted px-3 py-2 text-sm">
          <span className="font-medium text-foreground">{machineName}</span>
          <PublicOnlineBadge />
        </label>
      </div>
      <div data-testid="bot-provider-picker" className="flex flex-col gap-2">
        <div className="text-xs font-medium text-muted-foreground">Runtime</div>
        <div className="grid grid-cols-2 gap-2">
          {agents.map((id) => {
            const checked = state.runtime === id;
            return (
              <label
                key={id}
                data-motion-target={`tutorial-runtime-${id}`}
                className={cn(
                  "flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium",
                  checked ? "bg-sidebar-accent text-foreground ring-1 ring-primary" : "bg-muted text-muted-foreground",
                )}
              >
                <input type="radio" name={radioName} value={id} checked={checked} readOnly className="sr-only" />
                <ProviderLogo provider={id} className="size-3.5 shrink-0" />
                <span className="truncate">{runtimeLabel(id)}</span>
              </label>
            );
          })}
        </div>
      </div>
      {requiresExplicitModel(state.runtime) && (
        <div className="flex flex-col gap-2">
          <div className="text-xs font-medium text-muted-foreground">Model</div>
          <button
            type="button"
            data-testid="bot-model-select"
            className="flex h-9 w-full items-center justify-between rounded-lg bg-muted px-3 text-xs text-foreground"
          >
            <span className="truncate">{state.model ?? "Select a model"}</span>
            <ChevronDown className="size-3.5 text-muted-foreground" />
          </button>
          <div data-model-menu="">
            {state.modelOpen && (
              <div data-slot="select-content" className="rounded-lg bg-popover p-1 shadow-md">
                <div
                  role="option"
                  aria-selected={state.model === modelOption}
                  className="rounded-md bg-accent px-2.5 py-1.5 text-xs"
                >
                  {modelOption}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function GuideModalFrame({
  title,
  widthClass,
  children,
}: {
  title: string;
  widthClass: string;
  children: ReactNode;
}) {
  return (
    <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/25 p-6">
      <div className={cn("w-full rounded-xl bg-background p-6 shadow-2xl", widthClass)}>
        <div className="flex items-center justify-between">
          <div className="text-base font-semibold">{title}</div>
          <X className="size-4 text-muted-foreground" />
        </div>
        {children}
      </div>
    </div>
  );
}

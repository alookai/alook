import type { ChannelRef, Message, Seq } from "./cli-contract";

export type MessagePropertyMutation =
  | { type: "tag"; value: string[] }
  | { type: "emoji"; value: string }
  | {
      type: "mark";
      value: true;
      note?: string | null;
      follow?: boolean;
      blocked?: boolean;
      blockedBy?: string[];
      hold?: boolean;
      holdBy?: string[];
    };

export interface MessagePropertyRequest {
  channel: ChannelRef;
  seq: Seq;
  property: unknown;
}

export const MAX_MARK_NOTE_BYTES = 10 * 1024;
export const MAX_MARK_BLOCKED_BY = 10;

export interface OtherBotMark {
  handle: string;
  note: string | null;
  blocked: boolean;
  blockedBy?: string[];
  hold?: boolean;
  holdBy?: string[];
  updatedAt: string | null;
}

export type MessagePropertyMutationResult = MessagePropertyMutation & {
  changed: boolean;
  following?: boolean;
  blocked?: boolean;
  blockedBy?: string[];
  hold?: boolean;
  holdBy?: string[];
  otherBotMarks?: OtherBotMark[];
  updatedAt?: string | null;
};

export interface MessagePropertyEmojiEntry {
  emoji: string;
  actors: string[];
  me: boolean;
}

export type MessagePropertyValue =
  | { type: "tag"; value: string[] }
  | { type: "emoji"; value: MessagePropertyEmojiEntry[] }
  | {
      type: "mark";
      value: boolean;
      following: boolean;
      blocked?: boolean;
      blockedBy?: string[];
      hold?: boolean;
      holdBy?: string[];
      note: string | null;
      updatedAt: string | null;
      otherBotMarks: OtherBotMark[];
    };

export interface MessagePropertyListResult {
  capabilities: Array<MessagePropertyMutation["type"]>;
  properties: MessagePropertyValue[];
}

export interface MessageMarkListResponse {
  marked: Array<
    Message & {
      following: boolean;
      blocked?: boolean;
      blockedBy?: string[];
      hold?: boolean;
      holdBy?: string[];
      note: string | null;
      updatedAt: string | null;
      otherBotMarks: OtherBotMark[];
    }
  >;
}

import type { Message, MessageContent } from "../server/contract.js";
import { toLocalISO } from "./local-time.js";

export interface AgentReplyRef {
  msg_ref: string;
  sender: string;
}

export type AgentMessageContent = Omit<MessageContent, "replyTo"> & {
  replyTo?: AgentReplyRef;
};

export type FormattedAgentMessage<T extends Message = Message> = Omit<T, "seq" | "channel" | "content"> & {
  msg_ref: string;
  content: AgentMessageContent;
};

function normalizeSeqToken(seq: string): string {
  return seq.startsWith("#") ? seq : `#${seq}`;
}

export function formatMessageRef(channel: string, seq: string): string {
  return `${channel}${normalizeSeqToken(seq)}`;
}

export function formatAgentMessage<T extends Message>(message: T): FormattedAgentMessage<T> {
  const { seq, channel, sender, content, time, ...rest } = message;
  const formattedContent: AgentMessageContent = content?.replyTo
    ? {
        ...content,
        replyTo: {
          msg_ref: formatMessageRef(channel, content.replyTo.seq),
          sender: content.replyTo.sender,
        },
      }
    : (content as AgentMessageContent);

  return {
    msg_ref: formatMessageRef(channel, seq),
    sender,
    ...(formattedContent !== undefined ? { content: formattedContent } : {}),
    ...rest,
    ...(time !== undefined ? { time: toLocalISO(time) } : {}),
  } as FormattedAgentMessage<T>;
}

export function formatAgentMessages<T extends Message>(messages: readonly T[]): FormattedAgentMessage<T>[] {
  return messages.map(formatAgentMessage);
}

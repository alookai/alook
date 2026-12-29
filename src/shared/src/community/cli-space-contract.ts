import type { ChannelBotDefaultPermission, ChannelPostingPolicy } from "../lib/community-capabilities";
import type { ChannelType } from "../lib/community-roles";
import type { ChannelDefaultNotificationLevel } from "./notification-level";

export interface CategoryRef {
  name: string;
  private: boolean;
}

export type LeaveChannelResult = {
  left: string;
  scope: "thread" | "channel";
};

export type ChannelRenameResult = {
  channel: string;
  name: string;
};

export type LeaveServerResult = {
  left: string;
  scope: "server";
};

export interface CreateCategoryRequest {
  agentId?: string;
  server: string;
  name: string;
  private?: boolean;
}

export interface CategoryCreateResult {
  server: string;
  category: CategoryRef;
}

export interface CreateChannelRequest {
  agentId?: string;
  server: string;
  name: string;
  type?: ChannelType;
  category?: string;
  topic?: string;
  members?: string[];
  postingPolicy?: ChannelPostingPolicy;
  botDefaultPermission?: ChannelBotDefaultPermission;
  defaultNotificationLevel?: ChannelDefaultNotificationLevel;
}

export interface ChannelCreateResult {
  ref: string;
  name: string;
  type: ChannelType;
  visibility: "public" | "private";
  category?: string;
  topic?: string;
  members?: string[];
}

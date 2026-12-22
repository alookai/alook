import type { StoredChannelType } from "../../lib/community-roles";
import type { KernelChannelCaps } from "./types";

/**
 * Single source of truth for channel capability derivation.
 * Public server threads keep isPrivate=false; group_dm threads pass isPrivate=true.
 */
export function getChannelCaps(
  type: StoredChannelType,
  isPrivate: boolean,
): KernelChannelCaps {
  const participating =
    type === "dm" || type === "group_dm" || type === "thread" || type === "work_thread";
  const effectivePrivate =
    type === "dm" || type === "group_dm" || type === "work_thread" ? true : isPrivate;
  return {
    type,
    isPrivate: effectivePrivate,
    cursorModel: participating ? "participating" : "sparse",
    participating,
    maintainHasUnread: participating,
    defaultNotificationLevel: type === "work_thread" ? "mentions" : "all",
    systemAdvancesVisibleHead: false,
    supportsThreads: type === "text" || type === "forum" || type === "group_dm",
    supportsForumArchive: type === "forum" || type === "thread",
    supportsWorkAgentRole: type === "work_thread",
    usesFloorSeqOnJoin: type !== "dm" && type !== "work_thread",
  };
}

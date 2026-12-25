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
  const participating = type === "dm" || type === "group_dm" || type === "thread";
  const effectivePrivate = type === "dm" || type === "group_dm" ? true : isPrivate;
  return {
    type,
    isPrivate: effectivePrivate,
    cursorModel: participating ? "participating" : "sparse",
    participating,
    maintainHasUnread: participating,
    defaultNotificationLevel: "all",
    systemAdvancesVisibleHead: false,
    supportsThreads: type === "text" || type === "forum" || type === "group_dm",
    supportsForumArchive: type === "forum" || type === "thread",
    usesFloorSeqOnJoin: type !== "dm",
  };
}

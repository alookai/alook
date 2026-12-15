"use client"

export { default as FriendsRoute } from "../social/friends-route"
export { default as BotsRoute } from "../bots/me-bots-route"
export { default as MachinesRoute } from "../machines/me-machines-route"
export { default as WorkThreadsRoute } from "../work/me-work-threads-route"
export { MessageRoute } from "../messages/message-route"
export { default as PrivacyRoute } from "../bots/me-privacy-route"
export { default as ScheduleRoute } from "../schedule/me-schedule-route"
export { default as ServerSettingsRoute } from "./server-settings-route"
export { MeSidebar } from "./me-sidebar"
import { DmRoute } from "../channels/dm/dm-route"
import { registerLoadedDmRoute } from "./dm-route-cache"

registerLoadedDmRoute(DmRoute)

export { DmRoute }
export { ForumChannelSurface } from "../channels/forum/forum-channel-surface"
export { ThreadSplitParentSurface } from "../channels/thread-split-parent-surface"

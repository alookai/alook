import {
  requireMessageSurfaceAccess as baseSurfaceAccess,
  requireMessageSurfaceCommunicationAccess as baseSurfaceCommAccess,
} from "@alook/shared/community-permissions"
import { recordMediaEdgeTier } from "./member-dto"

export {
  annotateRestrictedPrivateChannelMembers,
  canCommunicateInServerChannel,
  evaluateKernelMessageSurfaceAccess,
  evaluatePrefetchedMessageSurfaceAccess,
  requireChannelAccess,
  requireChannelMember,
  requireDMAccess,
  requireNotBlocked,
  requireServerAdmin,
  requireServerCapabilities,
  requireServerCapability,
  requireServerMember,
  type MessageSurfaceAccess as ApiMessageSurfaceAccess,
  type PermissionResult as ApiPermissionResult,
} from "@alook/shared/community-permissions"

export const requireMessageSurfaceAccess: typeof baseSurfaceAccess = async (db, channelId, userId, options) => {
  const res = await baseSurfaceAccess(db, channelId, userId, options)
  if (res.ok) recordMediaEdgeTier(channelId, res.value)
  return res
}

export const requireMessageSurfaceCommunicationAccess: typeof baseSurfaceCommAccess = async (db, channelId, userId, options) => {
  const res = await baseSurfaceCommAccess(db, channelId, userId, options)
  if (res.ok) recordMediaEdgeTier(channelId, res.value)
  return res
}

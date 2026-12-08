import { isSafeRedirectPath } from "@alook/shared/safe-redirect"
import { nativeOauthProviderSchema } from "@alook/shared/native-oauth"
import { z } from "zod"

export const nativeOauthSnapshotSchema = z.object({
  attemptId: z.string(),
  provider: nativeOauthProviderSchema,
  redirectPath: z.string().refine(isSafeRedirectPath),
  expiresAt: z.number(),
  waiting: z.boolean(),
}).strict()

export type NativeOauthSnapshot = z.infer<typeof nativeOauthSnapshotSchema>

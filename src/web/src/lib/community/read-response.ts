import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { AlookSchemaMismatchError } from "@alook/sdk/errors"
import { decodeCommunityReadResponse as decodeSdkCommunityReadResponse } from "@alook/sdk/read-response"
import { BusinessSchemaMismatch } from "@/lib/business-schema-lifecycle"

export { communityReadTarget } from "./read-response-target"

export function decodeCommunityReadResponse(
  path: string,
  method: string | undefined,
  response: Response,
  value: unknown,
  requestedContract: number = BUSINESS_SCHEMA_VERSION,
): unknown {
  try {
    return decodeSdkCommunityReadResponse(path, method, response, value, requestedContract)
  } catch (error) {
    if (error instanceof AlookSchemaMismatchError) {
      throw new BusinessSchemaMismatch(error.expectedVersion, error.message)
    }
    throw error
  }
}

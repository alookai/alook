"use client"

import { createIdbPersister, shouldDehydrateApplicationQuery } from "@/lib/query-persister"
import { createPublicQueryProvider } from "./application-owner-core"

export {
  applicationKey,
  ApplicationOwnerProvider,
  assertApplicationOwner,
  captureApplicationOwner,
  createApplicationOwner,
  invalidateApplicationAuthentication,
  retireApplicationOwner,
  runApplicationRequest,
  useApplicationOwner,
  type ApplicationOwner,
} from "./application-owner-core"

export const PublicQueryProvider = createPublicQueryProvider({
  createPersister: (accountId) => createIdbPersister(accountId, "application"),
  shouldDehydrateQuery: (query) => shouldDehydrateApplicationQuery(query),
})

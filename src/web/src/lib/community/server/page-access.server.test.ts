import { beforeEach, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ resource: vi.fn(), channels: vi.fn(), context: vi.fn(), publicCheck: vi.fn(), communicate: vi.fn() }))
vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    queries: {
      ...actual.queries,
      communityPage: {
        ...actual.queries.communityPage,
        getReadableResource: (...args: unknown[]) => mocks.resource(...args),
        listReadablePageChannels: (...args: unknown[]) => mocks.channels(...args),
        getPageAccessContext: (...args: unknown[]) => mocks.context(...args),
        getPageByArtifactIdForPublicCheck: (...args: unknown[]) => mocks.publicCheck(...args),
      },
    },
  }
})
vi.mock("./permissions.server", () => ({ requireMessageSurfaceCommunicationAccess: (...args: unknown[]) => mocks.communicate(...args) }))
import { queries } from "@alook/shared"
import { pageAccessRole } from "./page-access.server"

beforeEach(() => {
  vi.clearAllMocks()
  mocks.resource.mockResolvedValue({ ownerUserId: "owner", botId: "publisher" })
  mocks.channels.mockResolvedValue([{ channelId: "read-only-dm", channelType: "dm" }, { channelId: "editable-dm", channelType: "dm" }])
  mocks.context.mockImplementation(async (_db, _artifactId, subject) => {
    const page = await mocks.resource()
    return {
      page,
      channels: await mocks.channels(),
      isHouseholdMember: Boolean(page && (subject === page.ownerUserId || subject === page.botId || subject === "sibling-bot")),
    }
  })
  mocks.publicCheck.mockResolvedValue(null)
  mocks.communicate.mockImplementation(async (_db, id) => ({ ok: id === "editable-dm" }))
})

it("uses any readable linked conversation for editor access, including a later editable DM source", async () => {
  expect(await pageAccessRole({} as never, "artifact", "reader")).toBe("editor")
  expect(mocks.communicate.mock.calls.map(call => call[1])).toEqual(["read-only-dm", "editable-dm"])
  mocks.channels.mockResolvedValue([{ channelId: "read-only-dm", channelType: "dm" }])
  expect(await pageAccessRole({} as never, "artifact", "reader")).toBe("viewer")
  mocks.resource.mockResolvedValue(null)
  expect(await pageAccessRole({} as never, "artifact", "reader")).toBeNull()
})

it("short-circuits to editor without redundant channel lookups when any readable non-DM channel is linked", async () => {
  mocks.channels.mockResolvedValue([{ channelId: "read-only-dm", channelType: "dm" }, { channelId: "server-text", channelType: "text" }])
  expect(await pageAccessRole({} as never, "artifact", "reader")).toBe("editor")
  expect(mocks.communicate).not.toHaveBeenCalled()
})

it("grants editor access to the owner and household sibling bots before any message links exist", async () => {
  mocks.channels.mockResolvedValue([])
  expect(await pageAccessRole({} as never, "artifact", "owner")).toBe("editor")
  expect(await pageAccessRole({} as never, "artifact", "publisher")).toBe("editor")
  expect(await pageAccessRole({} as never, "artifact", "sibling-bot")).toBe("editor")
  expect(mocks.communicate).not.toHaveBeenCalled()
})

it("grants strictly viewer access to matching public share subjects and denies stale or disabled tokens", async () => {
  const token = "T".repeat(43)
  const subject = await queries.communityPage.publicShareSubject(token)
  mocks.publicCheck.mockResolvedValueOnce({ id: "page", artifactId: "artifact", ownerUserId: "owner", publicShareToken: token })
  expect(await pageAccessRole({} as never, "artifact", subject)).toBe("viewer")
  expect(mocks.context).not.toHaveBeenCalled()

  mocks.publicCheck.mockResolvedValueOnce({ id: "page", artifactId: "artifact", ownerUserId: "owner", publicShareToken: "X".repeat(43) })
  expect(await pageAccessRole({} as never, "artifact", subject)).toBeNull()

  mocks.publicCheck.mockResolvedValueOnce({ id: "page", artifactId: "artifact", ownerUserId: "owner", publicShareToken: null })
  expect(await pageAccessRole({} as never, "artifact", subject)).toBeNull()
})

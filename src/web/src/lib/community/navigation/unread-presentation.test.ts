import { describe, expect, it } from "vitest"

import { selectUnreadPresentation } from "./unread-presentation"

describe("unread presentation", () => {
  it("keeps one diagnostic decision snapshot for account, reservation, active, mute, passive, and suppressed policy", () => {
    expect({
      unread: selectUnreadPresentation({ accountUnread: true }),
      passive: selectUnreadPresentation({ accountUnread: true, passive: true }),
      active: selectUnreadPresentation({ accountUnread: true, active: true }),
      muted: selectUnreadPresentation({ accountUnread: true, muted: true }),
      suppressed: selectUnreadPresentation({ accountUnread: true, suppressed: true }),
      reserved: selectUnreadPresentation({ accountUnread: true, reserved: true }),
    }).toMatchInlineSnapshot(`
      {
        "active": {
          "accountUnread": true,
          "active": true,
          "effectiveUnread": true,
          "emphasize": false,
          "muted": false,
          "passive": false,
          "reserved": false,
          "showDot": false,
          "state": "active",
          "suppressed": false,
        },
        "muted": {
          "accountUnread": true,
          "active": false,
          "effectiveUnread": true,
          "emphasize": false,
          "muted": true,
          "passive": false,
          "reserved": false,
          "showDot": true,
          "state": "muted",
          "suppressed": false,
        },
        "passive": {
          "accountUnread": true,
          "active": false,
          "effectiveUnread": true,
          "emphasize": false,
          "muted": false,
          "passive": true,
          "reserved": false,
          "showDot": true,
          "state": "passive",
          "suppressed": false,
        },
        "reserved": {
          "accountUnread": true,
          "active": false,
          "effectiveUnread": false,
          "emphasize": false,
          "muted": false,
          "passive": false,
          "reserved": true,
          "showDot": false,
          "state": "reserved",
          "suppressed": false,
        },
        "suppressed": {
          "accountUnread": true,
          "active": false,
          "effectiveUnread": false,
          "emphasize": false,
          "muted": false,
          "passive": false,
          "reserved": false,
          "showDot": false,
          "state": "suppressed",
          "suppressed": true,
        },
        "unread": {
          "accountUnread": true,
          "active": false,
          "effectiveUnread": true,
          "emphasize": true,
          "muted": false,
          "passive": false,
          "reserved": false,
          "showDot": true,
          "state": "unread",
          "suppressed": false,
        },
      }
    `)
  })
})

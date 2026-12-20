import { describe, expect, it } from "vitest"
import {
  E2eeEnvelopeSchema,
  extractMachineE2eePubKey,
  extractMachineHostFingerprint,
  MachineTunnelReqFrameSchema,
  MachineTunnelResFrameSchema,
  mergeMachineMetadata,
} from "../contracts/remote-clones-contract"
import { parseRef } from "./cli-contract"
import {
  formatLocalClonesBase,
  isLocalBeaconSyntax,
  isLocalClonesRef,
  isLocalRef,
  isValidLocalMachineId,
  parseLocalClonesTarget,
  parseRemoteBeacon,
} from "./local-clones-ref"
import { LOCAL_CLONES_CHANNEL, LOCAL_SERVER } from "./ref-constants"

const LOCAL_REF_PREFIX_RE = /^\/+\.local(?:\/|#|$)/i

function referenceIsLocalRef(rawRef: string): boolean {
  const trimmed = rawRef.trim()
  if (LOCAL_REF_PREFIX_RE.test(trimmed)) return true
  try { return parseRef(trimmed).server === LOCAL_SERVER } catch { return false }
}

function referenceIsLocalClonesRef(rawRef: string): boolean {
  try {
    const parsed = parseRef(rawRef.trim())
    return parsed.server === LOCAL_SERVER && parsed.channel === LOCAL_CLONES_CHANNEL
  } catch { return false }
}

describe("zero-dependency local-clones-ref parity with parseRef", () => {
  const cases = [
    "/.local/clones", "  /.local/clones  ", "/.local/clones#1", "/.local/clones#0", "/.local/clones#", "/.local/clones#abc",
    "/.local/clones/#1", "/.local/clones/#1#2", "/.local/clones/##5", "/.local/clones/#5#", "/.local/clones/#1#2#3",
    "/.local/clones/#abc", "/.local/clones/extra", "/.local/clones/#1/extra", "/.local/other", "/.local", "/.local#1",
    "//.local/clones", "/.LOCAL/clones", "/.dm/alice#1234", "/.group/grp_1", "/Server#1234/clones", "clones", "",
  ]

  it("matches parseRef-based isLocalRef and isLocalClonesRef across all edge cases", () => {
    for (const sample of cases) {
      expect(isLocalRef(sample), `isLocalRef(${JSON.stringify(sample)})`).toBe(referenceIsLocalRef(sample))
      expect(isLocalClonesRef(sample), `isLocalClonesRef(${JSON.stringify(sample)})`).toBe(referenceIsLocalClonesRef(sample))
    }
  })

  it("parses remote /.local/cm_<id> targets, stateless remote beacons, E2EE pubkeys, and tunnel frames", () => {
    for (const [id, ok] of [["cm_abc", true], ["cm_A1-b_2", true], ["cm_", false], ["cm_" + "a".repeat(65), false], ["cm_bad!id", false], ["other_id", false]] as const) {
      expect(isValidLocalMachineId(id)).toBe(ok)
    }
    expect(formatLocalClonesBase()).toBe("/.local/clones")
    expect(formatLocalClonesBase("cm_abc")).toBe("/.local/cm_abc")

    const validTargets: Array<[string, ReturnType<typeof parseLocalClonesTarget>]> = [
      ["/.local/clones", { machineId: null, channelBase: "/.local/clones", threadSeq: null, seq: null }],
      ["/.local/clones#2", { machineId: null, channelBase: "/.local/clones", threadSeq: null, seq: 2 }],
      ["/.local/clones/#1", { machineId: null, channelBase: "/.local/clones", threadSeq: 1, seq: null }],
      ["/.local/clones/#1#2", { machineId: null, channelBase: "/.local/clones", threadSeq: 1, seq: 2 }],
      ["/.local/cm_abc", { machineId: "cm_abc", channelBase: "/.local/cm_abc", threadSeq: null, seq: null }],
      ["/.local/cm_abc#2", { machineId: "cm_abc", channelBase: "/.local/cm_abc", threadSeq: null, seq: 2 }],
      ["/.local/cm_abc/#1", { machineId: "cm_abc", channelBase: "/.local/cm_abc", threadSeq: 1, seq: null }],
      ["/.local/cm_abc/#1#2", { machineId: "cm_abc", channelBase: "/.local/cm_abc", threadSeq: 1, seq: 2 }],
    ]
    for (const [ref, expected] of validTargets) {
      expect(isLocalRef(ref)).toBe(true)
      expect(isLocalClonesRef(ref)).toBe(true)
      expect(parseLocalClonesTarget(ref)).toEqual(expected)
    }
    for (const invalid of ["/.local/cm_", "/.local/cm_bad!id", `/.local/cm_${"x".repeat(65)}`, "/.local/other", "/.local/cm_abc#0", "/.local/cm_abc/#0", "/.local/cm_abc/#1#0", "/.local/cm_abc/extra", "/.local/cm_abc#1#2", "/Server#1234/cm_abc"]) {
      expect(parseLocalClonesTarget(invalid), invalid).toBeNull()
    }
    expect(isLocalClonesRef("/.local/cm_")).toBe(false)
    expect(isLocalClonesRef("/.local/cm_bad!id")).toBe(false)
    expect(isLocalRef("/.local/cm_bad!id")).toBe(true)

    expect(isLocalBeaconSyntax("l7f2")).toBe(true)
    expect(isLocalBeaconSyntax("r7f2")).toBe(false)
    expect(parseRemoteBeacon("cm_MacB_1:ra3f")).toEqual({ machineId: "cm_MacB_1", shortId: "ra3f" })
    expect(parseRemoteBeacon("cm_MacB_1:RA3F")).toEqual({ machineId: "cm_MacB_1", shortId: "ra3f" })
    expect(parseRemoteBeacon("CM_MacB_1:ra3f")).toBeNull()
    expect(parseRemoteBeacon("r7f2")).toBeNull()
    expect(parseRemoteBeacon("cm_MacB_1:la3f")).toBeNull()
    expect(parseRemoteBeacon("bad:ra3f")).toBeNull()

    const pub = "A".repeat(43)
    const fp = "a".repeat(64)
    expect(extractMachineE2eePubKey(JSON.stringify({ e2eePubKey: pub }))).toBe(pub)
    expect(extractMachineE2eePubKey(JSON.stringify({ e2eePubKey: "short" }))).toBeUndefined()
    expect(extractMachineE2eePubKey("not-json")).toBeUndefined()
    expect(extractMachineHostFingerprint(JSON.stringify({ hostFingerprint: fp }), "fallback")).toBe(fp)
    expect(extractMachineHostFingerprint(null, fp)).toBe(fp)
    expect(JSON.parse(mergeMachineMetadata(JSON.stringify({ custom: 1 }), JSON.stringify({ e2eePubKey: pub, hostFingerprint: fp }))!)).toEqual({
      custom: 1,
      e2eePubKey: pub,
      hostFingerprint: fp,
    })

    expect(E2eeEnvelopeSchema.safeParse({ epk: pub, iv: "a".repeat(16), tag: "b".repeat(22), ct: "c" }).success).toBe(true)
    expect(E2eeEnvelopeSchema.safeParse({ epk: pub, iv: "a".repeat(12), tag: "b".repeat(22), ct: "c" }).success).toBe(false)
    expect(E2eeEnvelopeSchema.safeParse({ epk: pub, iv: "a".repeat(16), tag: "b".repeat(10), ct: "c" }).success).toBe(false)
    expect(E2eeEnvelopeSchema.safeParse({ epk: pub, iv: "a".repeat(16), tag: `${"b".repeat(20)}==`, ct: "c" }).success).toBe(false)
    expect(MachineTunnelReqFrameSchema.safeParse({
      type: "machine:tunnel_req", requestId: "req_1", kind: "rpc", agentId: "bot_1",
      sourceMachineId: "cm_A", sourcePubKey: pub,
      envelope: { epk: pub, iv: "a".repeat(16), tag: "b".repeat(22), ct: "c" },
    }).success).toBe(true)
    expect(MachineTunnelResFrameSchema.safeParse({ type: "machine:tunnel_res", requestId: "req_1", status: 204 }).success).toBe(false)
    expect(MachineTunnelResFrameSchema.safeParse({ type: "machine:tunnel_res", requestId: "req_1", status: 200 }).success).toBe(true)
  })
})

import { afterEach, describe, expect, it } from "vitest"
import {
  TEXT_SCALE_ATTR,
  TEXT_SCALE_STORAGE_KEY,
  applyTextScaleToDocument,
  getCurrentTextScaleFactor,
  getCurrentTextScaleId,
  resolveTextScaleId,
  setTextScalePreference,
  textScaleBootstrapScript,
} from "./text-scale"

describe("text-scale preference", () => {
  afterEach(() => {
    document.documentElement.removeAttribute(TEXT_SCALE_ATTR)
    window.localStorage.removeItem(TEXT_SCALE_STORAGE_KEY)
  })

  it("resolves valid scale ids and falls back to default", () => {
    expect(resolveTextScaleId("compact")).toBe("compact")
    expect(resolveTextScaleId("large")).toBe("large")
    expect(resolveTextScaleId("xlarge")).toBe("xlarge")
    expect(resolveTextScaleId("unknown")).toBe("default")
    expect(resolveTextScaleId(null)).toBe("default")
  })

  it("persists selection and exposes O(1) scale factor via root attribute", () => {
    expect(getCurrentTextScaleId()).toBe("default")
    expect(getCurrentTextScaleFactor()).toBe(1)

    setTextScalePreference("large")
    expect(document.documentElement.getAttribute(TEXT_SCALE_ATTR)).toBe("large")
    expect(window.localStorage.getItem(TEXT_SCALE_STORAGE_KEY)).toBe("large")
    expect(getCurrentTextScaleFactor()).toBe(1.125)

    setTextScalePreference("default")
    expect(document.documentElement.hasAttribute(TEXT_SCALE_ATTR)).toBe(false)
    expect(window.localStorage.getItem(TEXT_SCALE_STORAGE_KEY)).toBeNull()
    expect(getCurrentTextScaleFactor()).toBe(1)
  })

  it("applies stored scale cleanly via the pre-paint bootstrap script", () => {
    window.localStorage.setItem(TEXT_SCALE_STORAGE_KEY, "xlarge")
    applyTextScaleToDocument("default")
    new Function(textScaleBootstrapScript)()
    expect(document.documentElement.getAttribute(TEXT_SCALE_ATTR)).toBe("xlarge")
    expect(getCurrentTextScaleFactor()).toBe(1.25)
  })
})

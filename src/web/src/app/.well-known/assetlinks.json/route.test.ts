import { describe, it, expect } from "vitest";
import { GET } from "./route";

describe("GET /.well-known/assetlinks.json", () => {
  it("returns 200 with application/json content type", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json");
  });

  it("returns verified Android asset links without placeholders", async () => {
    const response = await GET();
    const body = (await response.json()) as unknown[];
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("__PLACEHOLDER__");
    expect(serialized).not.toContain("ai.alook.app");
    expect(body).toEqual([
      {
        relation: ["delegate_permission/common.handle_all_urls"],
        target: {
          namespace: "android_app",
          package_name: "ai.alook.android",
          sha256_cert_fingerprints: [
            "9D:C6:ED:E9:4B:A6:63:EE:C9:EC:98:FF:7B:AF:D5:5E:24:8B:6C:4B:C2:15:7F:CF:04:2D:F5:9B:0E:41:08:06",
          ],
        },
      },
    ]);
  });
});

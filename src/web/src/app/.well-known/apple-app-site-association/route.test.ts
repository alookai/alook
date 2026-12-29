import { describe, it, expect } from "vitest";
import { GET } from "./route";

describe("GET /.well-known/apple-app-site-association", () => {
  it("returns 200 with application/json content type", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json");
  });

  it("returns scoped applinks without placeholders or wildcards", async () => {
    const response = await GET();
    const body = (await response.json()) as {
      applinks: {
        apps: unknown[];
        details: Array<{
          appID: string;
          components: Array<{ "/": string; comment: string }>;
        }>;
      };
    };
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("TEAM_ID");
    expect(serialized).not.toContain("ai.alook.app");
    expect(serialized).not.toContain('"*"');
    expect(body).toEqual({
      applinks: {
        apps: [],
        details: [
          {
            appID: "5RF24VHDQB.ai.alook.ios",
            components: [
              {
                "/": "/sign-in/mobile",
                comment: "Desktop-to-mobile QR sign-in handoff",
              },
            ],
          },
        ],
      },
    });
  });
});

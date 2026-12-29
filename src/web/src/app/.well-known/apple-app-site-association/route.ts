import { NextResponse } from "next/server";

export const dynamic = "force-static";

const APPLE_APP_SITE_ASSOCIATION = {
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
};

export async function GET() {
  return NextResponse.json(APPLE_APP_SITE_ASSOCIATION, {
    headers: {
      "Content-Type": "application/json",
    },
  });
}

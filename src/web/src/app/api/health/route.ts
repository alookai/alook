// Kept on alook-web for dev-zones.mjs port-3001 public-static-qa readiness probes.
import { NextResponse } from "next/server";

export async function GET() {
  return NextResponse.json({ status: "ok" });
}

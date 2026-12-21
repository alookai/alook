import { createInterface } from "readline";
import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION, DEV_PASSWORD } from "@alook/shared";
import { SELF_HOSTED_DIR } from "./constants.js";
import { join } from "path";
import { getOrCreateOwnerPasswordWithMeta } from "./secrets.js";

interface SignupResult {
  sessionCookie: string;
  userId: string;
  password: string;
  passwordPath: string;
}

interface PairingTokenResult {
  tokenId: string;
  expiresAt: string;
}

function prompt(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => { rl.close(); resolve(answer); });
  });
}

function extractSession(res: Response): { sessionCookie: string; userId: string } | null {
  const cookies = res.headers.getSetCookie?.() || [];
  const sessionCookie = cookies.find((c) => c.includes("better-auth.session_token")) || "";
  if (!sessionCookie) return null;
  return { sessionCookie, userId: "" };
}

export async function collectEmail(): Promise<string> {
  const { userInfo } = await import("os");
  const defaultEmail = `${userInfo().username || "user"}@alook.local`;
  console.log("\n📝 Create your account:\n");
  const input = await prompt(`  Email (${defaultEmail}): `);
  return input.trim() || defaultEmail;
}

async function signInWithEmail(baseURL: string, email: string, password: string): Promise<Response> {
  return fetch(`${baseURL}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: baseURL },
    body: JSON.stringify({ email, password }),
    redirect: "manual",
  });
}

export async function registerUser(baseURL: string, email: string): Promise<SignupResult> {
  const { userInfo } = await import("os");
  const name = userInfo().username || "User";
  const { password, path: passwordPath } = getOrCreateOwnerPasswordWithMeta();

  let res = await fetch(`${baseURL}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: baseURL },
    body: JSON.stringify({ email, password, name }),
    redirect: "manual",
  });

  if (!res.ok) {
    const text = await res.text();
    if (text.includes("already exists") || text.includes("already registered") || text.includes("User already")) {
      res = await signInWithEmail(baseURL, email, password);

      if (!res.ok) {
        const legacyRes = await signInWithEmail(baseURL, email, DEV_PASSWORD);
        const legacySession = legacyRes.ok ? extractSession(legacyRes) : null;
        if (legacySession) {
          const changeRes = await fetch(`${baseURL}/api/auth/change-password`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: baseURL,
              Cookie: legacySession.sessionCookie,
            },
            body: JSON.stringify({
              currentPassword: DEV_PASSWORD,
              newPassword: password,
              revokeOtherSessions: true,
            }),
            redirect: "manual",
          });
          if (!changeRes.ok) {
            console.error(`\nError: failed to upgrade legacy self-hosted owner password (${changeRes.status}).`);
            process.exit(1);
          }
          const upgradedSession = extractSession(changeRes) ?? legacySession;
          console.log(`  ✓ Upgraded legacy owner password and signed in (${email})`);
          return { ...upgradedSession, password, passwordPath };
        }
      }

      if (!res.ok) {
        console.error(`\nError: account exists but could not sign in.`);
        console.error(`Open ${baseURL} in browser and sign in manually.`);
        process.exit(1);
      }

      const session = extractSession(res);
      if (!session) {
        console.error(`\nError: account exists but could not get session.`);
        console.error(`Open ${baseURL} in browser and sign in manually.`);
        process.exit(1);
      }
      console.log(`  ✓ Signed in (${email})`);
      return { ...session, password, passwordPath };
    }
    console.error(`\nError: signup failed (${res.status}): ${text}`);
    process.exit(1);
  }

  const session = extractSession(res);
  if (!session) {
    console.error("\nError: no session cookie received after signup");
    process.exit(1);
  }

  console.log(`  ✓ Account created (${email})`);
  return { ...session, password, passwordPath };
}

export async function createPairingToken(baseURL: string, cookie: string): Promise<PairingTokenResult> {
  const res = await fetch(`${baseURL}/api/community/machines/pair`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: baseURL,
      Cookie: cookie,
      [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION),
    },
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`failed to create community pairing token (${res.status}): ${text}`);
  }

  const result = (await res.json()) as Partial<PairingTokenResult>;
  if (typeof result.tokenId !== "string" || !result.tokenId.startsWith("cmt_")) {
    throw new Error("community pairing endpoint returned an invalid token");
  }
  return result as PairingTokenResult;
}

export async function waitForServer(baseURL: string, timeoutMs = 90000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let dots = 0;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseURL}/api/auth/session`, { method: "GET" });
      if (res.status < 500) return;
    } catch {}
    dots++;
    if (dots % 10 === 0) {
      process.stdout.write("  still starting...\n");
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.error("Error: server did not start within 90 seconds");
  console.error(`Check logs at ${join(SELF_HOSTED_DIR, "logs", "web.log")}`);
  process.exit(1);
}

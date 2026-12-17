import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { randomBytes } from "crypto";
import { dirname, join } from "path";
import { SELF_HOSTED_DIR } from "./constants.js";

export function ensurePrivateDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    chmodSync(dirPath, 0o700);
  }
}

function writePrivateFile(filePath: string, content: string): void {
  ensurePrivateDir(dirname(filePath));
  writeFileSync(filePath, content, { mode: 0o600 });
  if (process.platform !== "win32") {
    chmodSync(filePath, 0o600);
  }
}

export function getOrCreateOwnerPassword(dirPath: string = SELF_HOSTED_DIR): string {
  ensurePrivateDir(dirPath);
  const passwordPath = join(dirPath, ".owner-password");
  let stat: ReturnType<typeof lstatSync> | null = null;
  try {
    stat = lstatSync(passwordPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Refusing non-regular owner password file: ${passwordPath}`);
    }
    if (process.platform !== "win32") {
      chmodSync(passwordPath, 0o600);
    }
    const existing = readFileSync(passwordPath, "utf-8").trim();
    if (existing.length > 0) return existing;
  }

  const password = randomBytes(32).toString("base64url");
  const tmpPath = `${passwordPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmpPath, `${password}\n`, { mode: 0o600, flag: "wx" });
    if (process.platform !== "win32") {
      chmodSync(tmpPath, 0o600);
    }
    renameSync(tmpPath, passwordPath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch {}
    throw err;
  }
  return password;
}

function generateSecret(): string {
  return randomBytes(32).toString("base64");
}

function extractKey(filePath: string, key: string): string | null {
  try {
    const content = readFileSync(filePath, "utf-8");
    const match = content.match(new RegExp(`^${key}=(.+)$`, "m"));
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

function setKey(content: string, key: string, value: string): string {
  const line = `${key}=${value}`;
  const pattern = new RegExp(`^${key}=.*$`, "m");
  const next = pattern.test(content) ? content.replace(pattern, line) : `${content.trimEnd()}\n${line}`;
  return `${next.trimEnd()}\n`;
}

function syncWorkerVars(filePath: string, encryptionKey: string, emptyKeys: string[] = []): void {
  let content = existsSync(filePath) ? readFileSync(filePath, "utf-8") : "";
  content = setKey(content, "ENCRYPTION_KEY", encryptionKey);
  for (const key of emptyKeys) {
    if (extractKey(filePath, key) === null && !new RegExp(`^${key}=`, "m").test(content)) {
      content = setKey(content, key, "");
    }
  }
  writePrivateFile(filePath, content);
}

export function ensureSecrets(webPort: number): void {
  ensurePrivateDir(SELF_HOSTED_DIR);
  const webVars = join(SELF_HOSTED_DIR, "web", ".dev.vars");
  const apiDir = join(SELF_HOSTED_DIR, "api");
  const apiVars = join(apiDir, ".dev.vars");
  const emailVars = join(SELF_HOSTED_DIR, "email-worker", ".dev.vars");
  const queueVars = join(SELF_HOSTED_DIR, "queue-worker", ".dev.vars");

  if (!existsSync(webVars)) {
    const authSecret = generateSecret();
    const encryptionKey = generateSecret();
    const content = [
      `BETTER_AUTH_SECRET=${authSecret}`,
      `BETTER_AUTH_URL=http://localhost:${webPort}`,
      `ENCRYPTION_KEY=${encryptionKey}`,
      `GITHUB_CLIENT_ID=`,
      `GITHUB_CLIENT_SECRET=`,
      `GOOGLE_CLIENT_ID=`,
      `GOOGLE_CLIENT_SECRET=`,
    ].join("\n");
    writePrivateFile(webVars, `${content}\n`);
    console.log("Generated web secrets");
  } else {
    const existingKey = extractKey(webVars, "ENCRYPTION_KEY");
    if (!existingKey) {
      writePrivateFile(
        webVars,
        setKey(readFileSync(webVars, "utf-8"), "ENCRYPTION_KEY", generateSecret()),
      );
    } else if (process.platform !== "win32") {
      ensurePrivateDir(dirname(webVars));
      chmodSync(webVars, 0o600);
    }
  }

  const encryptionKey = extractKey(webVars, "ENCRYPTION_KEY");
  if (!encryptionKey) throw new Error("Failed to establish the shared ENCRYPTION_KEY");

  if (existsSync(apiDir)) {
    const authSecret = extractKey(webVars, "BETTER_AUTH_SECRET") ?? generateSecret();
    const authUrl = extractKey(webVars, "BETTER_AUTH_URL") ?? `http://localhost:${webPort}`;
    let apiContent = existsSync(apiVars) ? readFileSync(apiVars, "utf-8") : "";
    apiContent = setKey(apiContent, "BETTER_AUTH_SECRET", authSecret);
    apiContent = setKey(apiContent, "BETTER_AUTH_URL", authUrl);
    apiContent = setKey(apiContent, "ENCRYPTION_KEY", encryptionKey);
    writePrivateFile(apiVars, apiContent);
  }

  syncWorkerVars(emailVars, encryptionKey);
  syncWorkerVars(queueVars, encryptionKey, [
    "APNS_TEAM_ID",
    "APNS_KEY_ID",
    "APNS_PRIVATE_KEY",
    "APNS_TOPIC",
    "FCM_PROJECT_ID",
    "FCM_CLIENT_EMAIL",
    "FCM_PRIVATE_KEY",
  ]);
  console.log("Synced worker secrets from web");
}

import type { DevPortProfile } from "@alook/shared";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "fs";
import { randomBytes } from "crypto";
import { dirname, join } from "path";
import { SELF_HOSTED_DIR } from "./constants.js";
import { SELF_HOSTED_SERVICES } from "./service-topology.js";

export function ensurePrivateDir(dirPath: string): void {
  let stat: ReturnType<typeof lstatSync> | null = null;
  try {
    stat = lstatSync(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Refusing non-directory self-hosted path: ${dirPath}`);
    }
    if (process.platform !== "win32" && typeof process.getuid === "function") {
      if (stat.uid !== process.getuid()) {
        throw new Error(`Self-hosted directory not owned by current user: ${dirPath}`);
      }
      if ((stat.mode & 0o022) !== 0) {
        throw new Error(`Refusing group/world-writable self-hosted directory: ${dirPath}`);
      }
      if ((stat.mode & 0o077) !== 0) chmodSync(dirPath, 0o700);
    }
    return;
  }
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    chmodSync(dirPath, 0o700);
  }
  const created = lstatSync(dirPath);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(`Refusing non-directory self-hosted path: ${dirPath}`);
  }
}

export function assertPrivateRegularFile(filePath: string, label: string, allowMissing = false): void {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(filePath);
  } catch (err) {
    if (allowMissing && (err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Refusing non-regular ${label}: ${filePath}`);
  }
  if (process.platform !== "win32" && typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error(`${label} not owned by current user: ${filePath}`);
  }
}

export function writePrivateFile(filePath: string, content: string): void {
  ensurePrivateDir(dirname(filePath));
  assertPrivateRegularFile(filePath, "self-hosted file", true);
  writeFileSync(filePath, content, { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(filePath, 0o600);
}

export function readSavedPorts(): DevPortProfile | null {
  const filePath = join(SELF_HOSTED_DIR, ".ports.json");
  if (!existsSync(filePath)) return null;
  try {
    assertPrivateRegularFile(filePath, "ports config");
    const parsed = JSON.parse(readFileSync(filePath, "utf-8")) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const ports: Record<string, number> = {};
    for (const service of SELF_HOSTED_SERVICES) {
      const value = parsed[service.key];
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) return null;
      ports[service.key] = value;
    }
    return ports as unknown as DevPortProfile;
  } catch {
    return null;
  }
}

export function writeSavedPorts(ports: DevPortProfile): void {
  writePrivateFile(join(SELF_HOSTED_DIR, ".ports.json"), `${JSON.stringify(ports, null, 2)}\n`);
}

function readExistingOwnerPassword(passwordPath: string): string {
  assertPrivateRegularFile(passwordPath, "owner password file");
  if (process.platform !== "win32") chmodSync(passwordPath, 0o600);
  const existing = readFileSync(passwordPath, "utf-8").trim();
  if (!existing) throw new Error(`Owner password file is empty: ${passwordPath}`);
  return existing;
}

export function getOrCreateOwnerPasswordWithMeta(
  dirPath: string = SELF_HOSTED_DIR,
): { password: string; created: boolean; path: string } {
  ensurePrivateDir(dirPath);
  const passwordPath = join(dirPath, ".owner-password");
  const candidate = randomBytes(32).toString("base64url");
  try {
    writeFileSync(passwordPath, `${candidate}\n`, { mode: 0o600, flag: "wx" });
    if (process.platform !== "win32") {
      chmodSync(passwordPath, 0o600);
    }
    return { password: candidate, created: true, path: passwordPath };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return { password: readExistingOwnerPassword(passwordPath), created: false, path: passwordPath };
  }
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
    let webContent = readFileSync(webVars, "utf-8");
    let changed = false;
    const existingKey = extractKey(webVars, "ENCRYPTION_KEY");
    if (!existingKey) {
      webContent = setKey(webContent, "ENCRYPTION_KEY", generateSecret());
      changed = true;
    }
    const existingAuthUrl = extractKey(webVars, "BETTER_AUTH_URL");
    const desiredAuthUrl = `http://localhost:${webPort}`;
    if (!existingAuthUrl || (/^http:\/\/localhost:\d+$/.test(existingAuthUrl) && existingAuthUrl !== desiredAuthUrl)) {
      webContent = setKey(webContent, "BETTER_AUTH_URL", desiredAuthUrl);
      changed = true;
    }
    if (changed) {
      writePrivateFile(webVars, webContent);
    } else if (process.platform !== "win32") {
      ensurePrivateDir(dirname(webVars));
      assertPrivateRegularFile(webVars, "self-hosted file");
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

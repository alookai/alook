import type { DevPortProfile } from "@alook/shared";
import { SELF_HOSTED_SERVICES } from "./service-topology.js";
import { randomBytes } from "node:crypto";
import { readFileSync } from "fs";
import { join } from "path";
import { SELF_HOSTED_DIR } from "./constants.js";
import { assertPrivateRegularFile, ensurePrivateDir, writePrivateFile } from "./secrets.js";

function deduplicateDevSection(content: string): string {
  const devIdx = content.indexOf("[dev]");
  if (devIdx === -1) return content;

  const nextSection = content.indexOf("\n[", devIdx + 1);
  const devEnd = nextSection === -1 ? content.length : nextSection;
  const before = content.slice(0, devIdx);
  const devBlock = content.slice(devIdx, devEnd);
  const after = content.slice(devEnd);

  const lines = devBlock.split("\n");
  const seen = new Map<string, number>();
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^(\w+)\s*=/);
    if (match) {
      if (seen.has(match[1])) {
        lines[seen.get(match[1])!] = "";
      }
      seen.set(match[1], i);
    }
  }
  const cleaned = lines.filter((l, i) => l !== "" || i === lines.length - 1).join("\n");
  return before + cleaned + after;
}

function applyDevPort(raw: string, port: number): string {
  let content = deduplicateDevSection(raw);
  if (content.includes("[dev]")) {
    const hasPort = /\[dev\][^\[]*?(?<!inspector_)port\s*=/.test(content);
    if (hasPort) {
      content = content.replace(/(\[dev\][^\[]*?)(?<!inspector_)port\s*=\s*\d+/, `$1port = ${port}`);
    } else {
      content = content.replace(/(\[dev\][^\[]*)/, `$1port = ${port}\n`);
    }
  } else {
    content += `\n[dev]\nport = ${port}\n`;
  }
  return content;
}

function applyInspectorPort(raw: string, inspectorPort: number): string {
  let content = deduplicateDevSection(raw);
  if (content.includes("inspector_port")) {
    content = content.replace(/inspector_port\s*=\s*\d+/, `inspector_port = ${inspectorPort}`);
  } else if (content.includes("[dev]")) {
    content = content.replace(/(\[dev\][^\[]*)/, `$1inspector_port = ${inspectorPort}\n`);
  } else {
    content += `\n[dev]\ninspector_port = ${inspectorPort}\n`;
  }
  return content;
}

function setVar(content: string, key: string, value: string): string {
  const pattern = new RegExp(`${key}\\s*=\\s*"[^"]*"`);
  if (pattern.test(content)) {
    return content.replace(pattern, `${key} = "${value}"`);
  }
  if (content.includes("[vars]")) {
    return content.replace(/\[vars\]/, `[vars]\n${key} = "${value}"`);
  }
  return content + `\n[vars]\n${key} = "${value}"\n`;
}

export function removeServiceBinding(content: string, binding: string): string {
  return content
    .split(/(?=^\[\[?[^\n]+\]\]?\s*$)/m)
    .filter((section) => {
      if (!section.startsWith("[[services]]")) return true;
      return !new RegExp(`^binding\\s*=\\s*"${binding}"$`, "m").test(section);
    })
    .join("");
}

export function patchWranglerConfigs(ports: DevPortProfile): void {
  ensurePrivateDir(SELF_HOSTED_DIR);
  const internalToken = randomBytes(32).toString("hex");

  for (const service of SELF_HOSTED_SERVICES) {
    const config = join(SELF_HOSTED_DIR, service.directory, "wrangler.toml");
    assertPrivateRegularFile(config, "wrangler config");
    let content = applyDevPort(readFileSync(config, "utf-8"), ports[service.key]);
    if (service.key === "web") {
      for (const target of SELF_HOSTED_SERVICES) {
        if ("urlVariable" in target) {
          content = setVar(content, target.urlVariable, `http://localhost:${ports[target.key]}`);
        }
      }
      content = setVar(content, "NODE_ENV", "development");
      content = setVar(content, "ALOOK_SELF_HOSTED", "1");
      content = setVar(content, "BLOG_DISCOVERY_REQUIRED", "false");
      content = removeServiceBinding(content, "BLOG_WORKER");
    } else if (service.key === "api") {
      for (const target of SELF_HOSTED_SERVICES) {
        if ("urlVariable" in target && target.key !== "api") {
          content = setVar(content, target.urlVariable, `http://localhost:${ports[target.key]}`);
        }
      }
      content = setVar(content, "NODE_ENV", "development");
      content = setVar(content, "ALOOK_SELF_HOSTED", "1");
      content = setVar(content, "ALOOK_INTERNAL_TOKEN", internalToken);
      content = setVar(content, "ALOOK_PUBLIC_SHARE_ORIGIN", "");
      content = setVar(content, "ALOOK_HTML_PREVIEW_ORIGIN", "");
      content = removeServiceBinding(content, "ALOOK_PAGE_HOST");
    } else {
      content = setVar(content, "ALOOK_INTERNAL_TOKEN", internalToken);
      if (service.key === "queueWorker") {
        content = setVar(content, "NODE_ENV", "development");
        content = setVar(content, "DEV_WS_DO_URL", `http://localhost:${ports.wsDo}`);
      }
    }
    content = applyInspectorPort(content, service.inspectorPort);
    writePrivateFile(config, content);
  }
}

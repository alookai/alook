#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = join(__dirname, "..");
const daemonRoot = join(appRoot, "..", "daemon");
const sourceDir = join(daemonRoot, "dist");
const sourceEntry = join(sourceDir, "cli", "index.js");
const targetDir = join(appRoot, "dist", "daemon");

if (!existsSync(sourceEntry)) throw new Error("@alook/daemon build did not produce dist/cli/index.js");

rmSync(join(appRoot, "dist", "cli"), { recursive: true, force: true });
rmSync(targetDir, { recursive: true, force: true });
mkdirSync(targetDir, { recursive: true });
cpSync(sourceDir, targetDir, { recursive: true });
console.log("[bundle-daemon] Copied @alook/daemon dist/ → dist/daemon/");

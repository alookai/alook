export function buildNodeLauncherSource() {
  return `#!/usr/bin/env node
const raw = typeof process !== "undefined" && process.versions && typeof process.versions.node === "string"
  ? process.versions.node
  : "";
const match = /^v?(\\d+)\\.(\\d+)\\.(\\d+)(?:-([^+]+))?(?:\\+.*)?$/.exec(raw.trim());
const major = match ? Number(match[1]) : 0;
const minor = match ? Number(match[2]) : 0;
const patch = match ? Number(match[3]) : 0;
const prerelease = match ? match[4] : undefined;
const supported = Boolean(match) && (
  major > 22
  || (major === 22 && minor > 12)
  || (major === 22 && minor === 12 && (patch > 0 || !prerelease))
);
if (!supported) {
  const trimmed = raw.trim();
  const detected = trimmed ? "v" + trimmed.replace(/^v/i, "") : "unknown";
  process.stderr.write(
    "Error: @alook/daemon requires Node.js >= 22.12 (detected " + detected + "). Upgrade Node.js to 22.12 or newer (or switch your active version with nvm/fnm/volta) and try again.\\n",
  );
  process.exit(1);
}
import("./main.js").then(
  function (mod) {
    return mod.main().then(function (code) {
      process.stdout.write("", function () {
        process.exit(code);
      });
    });
  },
  function (error) {
    process.stderr.write((error && error.stack ? error.stack : String(error)) + "\\n");
    process.exit(1);
  },
);
`;
}

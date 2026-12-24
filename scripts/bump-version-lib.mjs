export const CHANGELOG_RELATIVE_PATH = "src/web/src/lib/changelog.json";
export const CHANGELOG_SUMMARY_RELATIVE_PATH = "src/web/src/lib/changelog-summary.json";

const HEATMAP_WINDOW_DAYS = 30;
const HEATMAP_DAY_MS = 86_400_000;
const MIN_SUMMARY_ENTRIES = 5;

const BUMP_TYPES = new Set(["patch", "minor", "major"]);
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const RELEASE_TAG_BASE_URL = "https://github.com/alookai/alook/releases/tag/";

export function formatBumpUsage() {
  return [
    "Usage: pnpm bump <version|patch|minor|major> <--notes-file <path|-> | --notes <markdown>> [flags]",
    "",
    "Required Markdown format:",
    "  # Concise release title",
    "  Date: YYYY-MM-DD          # optional (defaults to today; must match --date if both are set)",
    "",
    "  - First user-facing highlight",
    "  - Second user-facing highlight",
    "",
    "Examples:",
    "  pnpm bump patch --notes-file release-notes.md",
    "  pnpm bump patch --notes-file - <<'EOF'",
    "  # Short release title",
    "",
    "  - First highlight",
    "  - Second highlight",
    "  EOF",
    "  pnpm bump patch --notes $'# Short release title\\n\\n- First highlight'",
    "  pnpm bump patch --dry-run --notes-file release-notes.md",
    "",
    "Optional flags:",
    "  --date YYYY-MM-DD   Release date (defaults to today; errors if conflicting with Date: line)",
    "  --dry-run           Validate and preview changelog entry without writing files or committing",
    "  --min-cli           Also update MIN_CLI_VERSION in wrangler.toml",
    "  --desktop           Trigger desktop build",
    "  --mobile            Publish this version to TestFlight and Android release workflow",
  ].join("\n");
}

export function bumpSemver(current, type) {
  const base = current.split("-")[0];
  const [major, minor, patch] = base.split(".").map(Number);
  if (type === "major") return `${major + 1}.0.0`;
  if (type === "minor") return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

export function resolveTargetVersion(versionArg, currentVersion) {
  if (BUMP_TYPES.has(versionArg)) {
    return bumpSemver(currentVersion, versionArg);
  }
  const normalized = versionArg.replace(/^v/, "");
  if (!SEMVER_PATTERN.test(normalized)) {
    throw new Error(`Invalid version: ${versionArg}`);
  }
  return normalized;
}

export function formatTodayDate(now = new Date()) {
  const year = String(now.getFullYear());
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function validateReleaseDate(dateStr) {
  if (typeof dateStr !== "string") {
    throw new Error(`Invalid release date: ${String(dateStr)} (expected YYYY-MM-DD)`);
  }
  const trimmed = dateStr.trim();
  const match = ISO_DATE_PATTERN.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid release date: "${dateStr}" (expected YYYY-MM-DD)`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date: "${trimmed}"`);
  }
  return trimmed;
}

export function parseBumpArgs(argv) {
  let versionArg = null;
  let updateMinCli = false;
  let includeDesktop = false;
  let includeMobile = false;
  let dryRun = false;
  let notesFile = undefined;
  let notes = undefined;
  let date = undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--min-cli") {
      updateMinCli = true;
      continue;
    }
    if (token === "--desktop") {
      includeDesktop = true;
      continue;
    }
    if (token === "--mobile") {
      includeMobile = true;
      continue;
    }
    if (token === "--dry-run") {
      dryRun = true;
      continue;
    }

    if (token.startsWith("--")) {
      const eqIndex = token.indexOf("=");
      const flag = eqIndex >= 0 ? token.slice(0, eqIndex) : token;
      const inlineValue = eqIndex >= 0 ? token.slice(eqIndex + 1) : undefined;

      if (!["--notes-file", "--notes", "--date"].includes(flag)) {
        throw new Error(`Unsupported flag: ${flag}`);
      }

      let value = inlineValue;
      if (value === undefined) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          throw new Error(`Missing value for ${flag}`);
        }
        value = next;
        i += 1;
      }

      if (flag === "--notes-file") {
        if (notesFile !== undefined) throw new Error("Duplicate --notes-file flag");
        notesFile = value;
      } else if (flag === "--notes") {
        if (notes !== undefined) throw new Error("Duplicate --notes flag");
        notes = value;
      } else if (flag === "--date") {
        if (date !== undefined) throw new Error("Duplicate --date flag");
        date = value;
      }
      continue;
    }

    if (versionArg !== null) {
      throw new Error(`Unexpected argument: ${token}`);
    }
    versionArg = token;
  }

  if (!versionArg) {
    throw new Error("Missing version argument (<version|patch|minor|major>)");
  }

  return {
    versionArg,
    updateMinCli,
    includeDesktop,
    includeMobile,
    dryRun,
    notesFile,
    notes,
    date,
  };
}

export function parseMarkdownReleaseNotes(content) {
  if (typeof content !== "string") {
    throw new Error("Release notes must be a Markdown string");
  }

  const lines = content.replace(/\r\n/g, "\n").split("\n");
  let start = 0;
  let end = lines.length - 1;
  while (start <= end && lines[start].trim() === "") start += 1;
  while (end >= start && lines[end].trim() === "") end -= 1;

  if (start > end) {
    throw new Error("Release notes cannot be empty");
  }

  const firstLine = lines[start];
  const headingMatch = /^# (.+)$/.exec(firstLine);
  const title = headingMatch ? headingMatch[1].trim() : "";
  if (!headingMatch || !title) {
    throw new Error(
      `Release notes line ${start + 1} must be a Markdown H1 heading ("# Release title"): "${firstLine.trim()}"`,
    );
  }

  let date = undefined;
  let checkedMetadata = false;
  const highlights = [];

  for (let i = start + 1; i <= end; i += 1) {
    const rawLine = lines[i];
    if (rawLine.trim() === "") continue;

    if (!checkedMetadata) {
      checkedMetadata = true;
      const dateMatch = /^date:\s*(.*)$/i.exec(rawLine);
      if (dateMatch) {
        date = validateReleaseDate(dateMatch[1]);
        continue;
      }
    }

    const bulletMatch = /^- (.+)$/.exec(rawLine);
    const bulletText = bulletMatch ? bulletMatch[1].trim() : "";
    if (!bulletMatch || !bulletText) {
      throw new Error(
        `Release notes line ${i + 1} must be a strict Markdown "- " bullet point: "${rawLine}"`,
      );
    }
    highlights.push(bulletText);
  }

  if (highlights.length === 0) {
    throw new Error('At least one strict Markdown "- <highlight>" bullet point is required');
  }

  return { title, highlights, date };
}

export function resolveReleaseNotes(
  { notesFile, notes, date },
  { readFile, readStdin, now = new Date() } = {},
) {
  if (notesFile !== undefined && notes !== undefined) {
    throw new Error("Cannot combine --notes-file and --notes");
  }
  if (notesFile === undefined && notes === undefined) {
    throw new Error(
      'Release notes are required. Provide --notes-file <path|-> or --notes "<markdown>".',
    );
  }

  let rawContent;
  if (notesFile !== undefined) {
    const trimmedPath = notesFile.trim();
    if (!trimmedPath) {
      throw new Error("--notes-file path cannot be empty");
    }
    rawContent = trimmedPath === "-" ? readStdin() : readFile(trimmedPath);
  } else {
    rawContent = notes;
  }

  const parsed = parseMarkdownReleaseNotes(rawContent);
  const cliDate = date !== undefined ? validateReleaseDate(date) : undefined;
  if (cliDate !== undefined && parsed.date !== undefined && cliDate !== parsed.date) {
    throw new Error(
      `Conflicting release dates: --date "${cliDate}" does not match "Date: ${parsed.date}" in release notes`,
    );
  }

  return {
    title: parsed.title,
    highlights: parsed.highlights,
    date: cliDate ?? parsed.date ?? formatTodayDate(now),
  };
}

export function buildChangelogEntry({ version, date, title, highlights }) {
  const tag = `v${version}`;
  return {
    version: tag,
    date,
    summary: title,
    highlights,
    releaseUrl: `${RELEASE_TAG_BASE_URL}${tag}`,
  };
}

export function prependChangelogEntry(existingEntries, newEntry) {
  if (!Array.isArray(existingEntries)) {
    throw new Error(`Invalid changelog format in ${CHANGELOG_RELATIVE_PATH}: expected a JSON array`);
  }
  if (existingEntries.some((entry) => entry && entry.version === newEntry.version)) {
    throw new Error(`Changelog already contains ${newEntry.version} in ${CHANGELOG_RELATIVE_PATH}`);
  }
  return [newEntry, ...existingEntries];
}

export function formatChangelogJson(entries) {
  return JSON.stringify(entries, null, 2) + "\n";
}

export function buildChangelogSummaryEntries(
  entries,
  days = HEATMAP_WINDOW_DAYS,
  minEntries = MIN_SUMMARY_ENTRIES,
) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const anchorMs = Date.parse(`${entries[0].date}T00:00:00Z`);
  const cutoffMs = Number.isFinite(anchorMs) ? anchorMs - (days - 1) * HEATMAP_DAY_MS : -Infinity;
  return entries
    .filter((entry, index) => {
      if (index < minEntries) return true;
      const entryMs = Date.parse(`${entry.date}T00:00:00Z`);
      return Number.isFinite(entryMs) && entryMs >= cutoffMs;
    })
    .map((entry) => ({
      version: entry.version,
      date: entry.date,
      summary: entry.summary,
      highlightCount: Array.isArray(entry.highlights) ? entry.highlights.length : 0,
    }));
}

export function planBumpRelease({
  argv,
  currentVersion,
  existingChangelogEntries,
  readFile,
  readStdin,
  now = new Date(),
}) {
  const parsed = parseBumpArgs(argv);
  const version = resolveTargetVersion(parsed.versionArg, currentVersion);
  const releaseNotes = resolveReleaseNotes(parsed, { readFile, readStdin, now });
  const changelogEntry = buildChangelogEntry({ version, ...releaseNotes });
  const updatedChangelogEntries = prependChangelogEntry(existingChangelogEntries, changelogEntry);

  return {
    version,
    updateMinCli: parsed.updateMinCli,
    includeDesktop: parsed.includeDesktop,
    includeMobile: parsed.includeMobile,
    dryRun: parsed.dryRun,
    changelogEntry,
    updatedChangelogEntries,
  };
}

export function formatDryRunSummary({
  version,
  changelogEntry,
  targetFiles,
  updateMinCli,
  includeDesktop,
  includeMobile,
}) {
  const flags = [
    updateMinCli ? "--min-cli" : null,
    includeDesktop ? "--desktop" : null,
    includeMobile ? "--mobile" : null,
  ].filter(Boolean);

  return [
    `[dry-run] Target release: v${version}`,
    `[dry-run] Flags: ${flags.length > 0 ? flags.join(", ") : "none"}`,
    `[dry-run] Commit message: release: v${version}`,
    `[dry-run] Files to update (${targetFiles.length}):`,
    ...targetFiles.map((file) => `  - ${file}`),
    `[dry-run] Changelog entry to prepend to ${CHANGELOG_RELATIVE_PATH}:`,
    JSON.stringify(changelogEntry, null, 2),
    "[dry-run] No files were modified and no git commands were run.",
  ].join("\n");
}

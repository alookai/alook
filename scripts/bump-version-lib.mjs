export const CHANGELOG_RELATIVE_PATH = "src/web/src/lib/changelog.json";
export const CHANGELOG_SUMMARY_RELATIVE_PATH = "src/web/src/lib/changelog-summary.json";

const HEATMAP_WINDOW_DAYS = 30;
const HEATMAP_DAY_MS = 86_400_000;
const MIN_SUMMARY_ENTRIES = 5;

const AUTO_VERSION_TOKEN = "auto";
const LEGACY_BUMP_TYPES = new Set(["patch", "minor", "major"]);
const MAX_MSI_MAJOR = 255;
const MAX_MSI_MINOR = 255;
const MAX_MSI_PATCH = 65_535;
const MAX_DAILY_RELEASE_SEQ = 99;
const CALVER_BASE_YEAR = 2000;

const PRERELEASE_ID = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)";
const SEMVER_PATTERN = new RegExp(
  `^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-(${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*))?$`,
);
const RELEASE_TAG_PREFIX_PATTERN = /^(?:daemon-)?v/;
const NUMERIC_ID_PATTERN = /^(0|[1-9]\d*)$/;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const RELEASE_TAG_BASE_URL = "https://github.com/alookai/alook/releases/tag/";

export function formatBumpUsage() {
  return [
    "Usage: pnpm bump [auto|<X.Y.Z>] <--notes-file <path|-> | --notes <markdown>> [flags]",
    "",
    "Version format: YY.M.DDR in UTC (e.g. 26.12.2501, 26.12.2502, Jan 5 -> 26.1.501).",
    'Omit the version argument (or pass "auto") to compute the next UTC release automatically.',
    "",
    "Required Markdown format:",
    "  # Concise release title",
    "  Date: YYYY-MM-DD          # optional (defaults to UTC today; must match --date if both are set)",
    "",
    "  - First user-facing highlight",
    "  - Second user-facing highlight",
    "",
    "Examples:",
    "  pnpm bump --notes-file release-notes.md",
    "  pnpm bump --notes-file - <<'EOF'",
    "  # Short release title",
    "",
    "  - First highlight",
    "  - Second highlight",
    "  EOF",
    "  pnpm bump --notes $'# Short release title\\n\\n- First highlight'",
    "  pnpm bump --dry-run --notes-file release-notes.md",
    "  pnpm bump 26.12.2801 --notes-file release-notes.md",
    "",
    "Optional flags:",
    "  --date YYYY-MM-DD   Release date in UTC (defaults to UTC today; errors if conflicting with Date:)",
    "  --dry-run           Validate and preview changelog entry without writing files or committing",
    "  --min-cli           Also update MIN_CLI_VERSION in wrangler.toml",
    "  --desktop           Trigger desktop build",
    "  --mobile            Publish this version to TestFlight and Android release workflow",
  ].join("\n");
}

function formatLegacyBumpError(token) {
  return [
    `Legacy bump type "${token}" is no longer supported; releases use YY.M.DDR (UTC).`,
    'Omit the version argument (or pass "auto") to compute the next UTC release, or pass an explicit X.Y.Z.',
  ].join(" ");
}

function parseSemverString(raw) {
  const match = SEMVER_PATTERN.exec(raw);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  return {
    major,
    minor,
    patch,
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

export function compareVersions(aRaw, bRaw) {
  const a = parseSemverString(String(aRaw).replace(RELEASE_TAG_PREFIX_PATTERN, ""));
  const b = parseSemverString(String(bRaw).replace(RELEASE_TAG_PREFIX_PATTERN, ""));
  if (!a || !b) {
    throw new Error(`Cannot compare invalid SemVer versions: "${aRaw}" vs "${bRaw}"`);
  }
  const core = a.major - b.major || a.minor - b.minor || a.patch - b.patch;
  if (core !== 0) return Math.sign(core);
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const maxLen = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < maxLen; i += 1) {
    const aPart = a.prerelease[i];
    const bPart = b.prerelease[i];
    if (aPart === undefined) return -1;
    if (bPart === undefined) return 1;
    if (aPart === bPart) continue;
    const aNum = NUMERIC_ID_PATTERN.test(aPart);
    const bNum = NUMERIC_ID_PATTERN.test(bPart);
    if (aNum && bNum) {
      if (aPart.length !== bPart.length) return aPart.length > bPart.length ? 1 : -1;
      return aPart > bPart ? 1 : -1;
    }
    if (aNum !== bNum) return aNum ? -1 : 1;
    return aPart > bPart ? 1 : -1;
  }
  return 0;
}

function assertMsiVersionBounds({ major, minor, patch }, version) {
  if (major > MAX_MSI_MAJOR) {
    throw new Error(
      `Invalid version "${version}": major ${major} must be in 0..${MAX_MSI_MAJOR} (Windows MSI limit)`,
    );
  }
  if (minor > MAX_MSI_MINOR) {
    throw new Error(
      `Invalid version "${version}": minor ${minor} must be in 0..${MAX_MSI_MINOR} (Windows MSI limit)`,
    );
  }
  if (patch > MAX_MSI_PATCH) {
    throw new Error(
      `Invalid version "${version}": patch ${patch} must be in 0..${MAX_MSI_PATCH} (Windows MSI limit)`,
    );
  }
}

function parseExplicitVersion(versionArg) {
  const normalized = String(versionArg).replace(/^v/, "");
  const parsed = parseSemverString(normalized);
  if (!parsed) {
    throw new Error(
      `Invalid version: ${versionArg} (expected SemVer X.Y.Z without leading zeros, e.g. 26.12.2801)`,
    );
  }
  if (parsed.prerelease.length > 0) {
    throw new Error(
      `Prerelease version "${normalized}" is not supported by pnpm bump; use stable X.Y.Z (e.g. 26.12.2801)`,
    );
  }
  assertMsiVersionBounds(parsed, normalized);
  return normalized;
}

export function formatTodayDate(now = new Date()) {
  const year = String(now.getUTCFullYear());
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  const day = String(now.getUTCDate()).padStart(2, "0");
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

function collectStableReleaseVersions({
  currentVersion,
  existingChangelogEntries,
  existingReleaseTags,
}) {
  const candidates = [currentVersion];
  if (Array.isArray(existingChangelogEntries)) {
    for (const entry of existingChangelogEntries) {
      if (entry && typeof entry.version === "string") {
        candidates.push(entry.version);
      }
    }
  }
  if (Array.isArray(existingReleaseTags)) {
    for (const tag of existingReleaseTags) {
      candidates.push(tag);
    }
  }

  const stable = [];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const normalized = candidate.trim().replace(RELEASE_TAG_PREFIX_PATTERN, "");
    const parsed = parseSemverString(normalized);
    if (!parsed || parsed.prerelease.length > 0) continue;
    stable.push({ normalized, parsed });
  }
  return stable;
}

export function computeNextCalverVersion({
  releaseDate,
  currentVersion,
  existingChangelogEntries = [],
  existingReleaseTags = [],
}) {
  const validatedDate = validateReleaseDate(releaseDate);
  const [year, month, day] = validatedDate.split("-").map(Number);
  const major = year - CALVER_BASE_YEAR;
  if (major < 0 || major > MAX_MSI_MAJOR) {
    throw new Error(
      `Release date "${validatedDate}" yields major ${major}, outside supported range 0..${MAX_MSI_MAJOR}`,
    );
  }
  const minor = month;

  let maxSeq = 0;
  const stableVersions = collectStableReleaseVersions({
    currentVersion,
    existingChangelogEntries,
    existingReleaseTags,
  });
  for (const { parsed } of stableVersions) {
    if (parsed.major !== major || parsed.minor !== minor) continue;
    const patchDay = Math.floor(parsed.patch / 100);
    const patchSeq = parsed.patch % 100;
    if (patchDay === day && patchSeq >= 1 && patchSeq <= MAX_DAILY_RELEASE_SEQ) {
      maxSeq = Math.max(maxSeq, patchSeq);
    }
  }

  const nextSeq = maxSeq + 1;
  if (nextSeq > MAX_DAILY_RELEASE_SEQ) {
    throw new Error(
      `Daily release sequence for ${validatedDate} exceeds ${MAX_DAILY_RELEASE_SEQ} (cannot overflow into next day)`,
    );
  }

  return `${major}.${minor}.${day * 100 + nextSeq}`;
}

export function resolveTargetVersion(
  versionArg,
  { currentVersion, releaseDate, existingChangelogEntries = [], existingReleaseTags = [] },
) {
  if (LEGACY_BUMP_TYPES.has(versionArg)) {
    throw new Error(formatLegacyBumpError(versionArg));
  }
  const normalizedCurrent = String(currentVersion ?? "").replace(/^v/, "");
  if (!parseSemverString(normalizedCurrent)) {
    throw new Error(`Invalid current version: ${String(currentVersion)}`);
  }

  const targetVersion =
    !versionArg || versionArg === AUTO_VERSION_TOKEN
      ? computeNextCalverVersion({
          releaseDate,
          currentVersion: normalizedCurrent,
          existingChangelogEntries,
          existingReleaseTags,
        })
      : parseExplicitVersion(versionArg);

  if (Array.isArray(existingReleaseTags)) {
    const conflictingTag = existingReleaseTags
      .map((tag) => String(tag).trim())
      .find((tag) => tag === `v${targetVersion}` || tag === `daemon-v${targetVersion}`);
    if (conflictingTag) {
      throw new Error(`Release tag ${conflictingTag} already exists`);
    }
  }

  let maxExisting = normalizedCurrent;
  const stableVersions = collectStableReleaseVersions({
    currentVersion: normalizedCurrent,
    existingChangelogEntries,
    existingReleaseTags,
  });
  for (const { normalized } of stableVersions) {
    if (compareVersions(normalized, maxExisting) > 0) {
      maxExisting = normalized;
    }
  }

  if (compareVersions(targetVersion, maxExisting) <= 0) {
    throw new Error(
      `Target version ${targetVersion} must be greater than existing release ${maxExisting}`,
    );
  }

  return targetVersion;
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
    if (LEGACY_BUMP_TYPES.has(token)) {
      throw new Error(formatLegacyBumpError(token));
    }
    versionArg = token;
  }

  return {
    versionArg: versionArg ?? AUTO_VERSION_TOKEN,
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
  existingReleaseTags = [],
  readFile,
  readStdin,
  now = new Date(),
}) {
  const parsed = parseBumpArgs(argv);
  if (parsed.versionArg !== AUTO_VERSION_TOKEN) {
    parseExplicitVersion(parsed.versionArg);
  }
  const releaseNotes = resolveReleaseNotes(parsed, { readFile, readStdin, now });
  const version = resolveTargetVersion(parsed.versionArg, {
    currentVersion,
    releaseDate: releaseNotes.date,
    existingChangelogEntries,
    existingReleaseTags,
  });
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
    "[dry-run] No files were modified and no git write commands were run.",
  ].join("\n");
}

export function updateIosProjectShortVersion(projectYaml, version) {
  const match = projectYaml.match(/^\s*CFBundleShortVersionString:\s*(\S+)\s*$/m);
  if (!match) {
    throw new Error("CFBundleShortVersionString is missing from the generated iOS project");
  }
  let count = 0;
  const content = projectYaml.replace(
    /^(\s*CFBundleShortVersionString:\s*)\S+\s*$/gm,
    (_, prefix) => {
      count += 1;
      return `${prefix}${version}`;
    },
  );
  return { content, previousVersion: match[1], count };
}

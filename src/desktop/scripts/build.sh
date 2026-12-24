#!/bin/sh
set -e

icons_dir=""
icons_config=""
cleanup() {
  if [ -n "$icons_dir" ]; then
    rm -rf "$icons_dir"
  fi
}
trap cleanup EXIT

if [ "$(uname -s)" = "Darwin" ] && command -v xcrun >/dev/null 2>&1 && xcrun -f actool >/dev/null 2>&1; then
  icons_dir=$(mktemp -d "${TMPDIR:-/tmp}/alook-macos-icons.XXXXXX")
  node ../../scripts/ci/release/compile-macos-icon.mjs \
    --input src-tauri/icons/Alook.icon \
    --app-icon Alook \
    --out-dir "$icons_dir" \
    --icns-name icon.icns
  icons_config="$icons_dir/tauri.macos-icons.conf.json"
  node -e '
    const fs = require("node:fs");
    fs.writeFileSync(
      process.argv[1],
      JSON.stringify({ bundle: { macOS: { files: { "Resources/Assets.car": process.argv[2] } } } }),
    );
  ' "$icons_config" "$icons_dir/Assets.car"
fi

if [ -z "$TAURI_SIGNING_PRIVATE_KEY" ]; then
  if [ -n "$icons_config" ]; then
    tauri build --config '{"bundle":{"createUpdaterArtifacts":false}}' --config "$icons_config" "$@"
    exit $?
  fi
  exec tauri build --config '{"bundle":{"createUpdaterArtifacts":false}}' "$@"
fi

if [ -n "$icons_config" ]; then
  tauri build --config "$icons_config" "$@"
  exit $?
fi

exec tauri build "$@"

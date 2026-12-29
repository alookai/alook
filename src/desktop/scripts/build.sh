#!/bin/sh
set -e

overlay_dir=""
overlay_config=""
cleanup() {
  if [ -n "$overlay_dir" ]; then
    rm -rf "$overlay_dir"
  fi
}
trap cleanup EXIT

host_os="$(uname -s)"
if [ "$host_os" = "Darwin" ] || [ "$host_os" = "Linux" ]; then
  cargo build --locked --release -p alook-cli-shim --manifest-path src-tauri/Cargo.toml
  overlay_dir=$(mktemp -d "${TMPDIR:-/tmp}/alook-desktop-overlay.XXXXXX")
  overlay_config="$overlay_dir/tauri.overlay.json"
  shim_path="$(pwd)/src-tauri/target/release/alook-cli-shim"

  if [ "$host_os" = "Darwin" ]; then
    assets_car=""
    if command -v xcrun >/dev/null 2>&1 && xcrun -f actool >/dev/null 2>&1; then
      node ../../scripts/ci/release/compile-macos-icon.mjs \
        --input src-tauri/icons/Alook.icon \
        --app-icon Alook \
        --out-dir "$overlay_dir" \
        --icns-name icon.icns
      assets_car="$overlay_dir/Assets.car"
    fi
    node -e '
      const fs = require("node:fs");
      const files = { "MacOS/alook-cli-shim": process.argv[2] };
      if (process.argv[3]) files["Resources/Assets.car"] = process.argv[3];
      fs.writeFileSync(process.argv[1], JSON.stringify({ bundle: { macOS: { files } } }));
    ' "$overlay_config" "$shim_path" "$assets_car"
  else
    node -e '
      const fs = require("node:fs");
      fs.writeFileSync(
        process.argv[1],
        JSON.stringify({ bundle: { resources: { [process.argv[2]]: "alook-cli-shim" } } }),
      );
    ' "$overlay_config" "$shim_path"
  fi
fi

if [ -z "$TAURI_SIGNING_PRIVATE_KEY" ]; then
  if [ -n "$overlay_config" ]; then
    tauri build --config '{"bundle":{"createUpdaterArtifacts":false}}' --config "$overlay_config" "$@"
    exit $?
  fi
  exec tauri build --config '{"bundle":{"createUpdaterArtifacts":false}}' "$@"
fi

if [ -n "$overlay_config" ]; then
  tauri build --config "$overlay_config" "$@"
  exit $?
fi

exec tauri build "$@"

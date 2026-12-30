#!/usr/bin/env bash
set -euo pipefail

: "${STAGE_DIR:?STAGE_DIR is required}"
: "${EXPECTED_TARGET:?EXPECTED_TARGET is required}"
: "${EXPECTED_VERSION:?EXPECTED_VERSION is required}"
: "${EXPECTED_TEAM_ID:?EXPECTED_TEAM_ID is required}"
: "${EXPECTED_SIGNING_IDENTITY:?EXPECTED_SIGNING_IDENTITY is required}"

case "$EXPECTED_TARGET" in
  aarch64-apple-darwin)
    stage_target="macos-aarch64"
    release_arch="aarch64"
    binary_arch="arm64"
    ;;
  x86_64-apple-darwin)
    stage_target="macos-x86_64"
    release_arch="x64"
    binary_arch="x86_64"
    ;;
  *)
    echo "Unsupported macOS target: $EXPECTED_TARGET" >&2
    exit 1
    ;;
esac

repository_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
stage_dir=$(cd "$STAGE_DIR" && pwd)
dmg="$stage_dir/files/Alook_${EXPECTED_VERSION}_${release_arch}.dmg"
archive="$stage_dir/files/Alook_${EXPECTED_VERSION}_${release_arch}.app.tar.gz"
archive_signature="${archive}.sig"

node "$repository_root/scripts/ci/release/desktop-release-artifacts.mjs" validate \
  --target "$stage_target" --version "$EXPECTED_VERSION" --stage "$stage_dir"
node "$repository_root/scripts/ci/release/verify-minisign.mjs" \
  --file "$archive" --signature "$archive_signature" \
  --config "$repository_root/src/desktop/src-tauri/tauri.conf.json" \
  --version "$EXPECTED_VERSION" --trusted-file "Alook.app.tar.gz"

work_dir=$(mktemp -d "$RUNNER_TEMP/alook-macos-verify.XXXXXX")
mount_dir="$work_dir/dmg"
archive_dir="$work_dir/archive"
mkdir "$mount_dir" "$archive_dir"
mounted=0
cleanup() {
  if [[ "$mounted" == 1 ]]; then hdiutil detach "$mount_dir" -quiet || true; fi
  rm -rf "$work_dir"
}
trap cleanup EXIT

assert_app() {
  local app_path=$1
  local label=$2
  local signature entitlements executable architectures version identifier

  codesign --verify --deep --strict --verbose=2 "$app_path"
  signature=$(codesign -dvvv "$app_path" 2>&1)
  grep -Fq "Identifier=ai.alook.desktop" <<<"$signature"
  grep -Fq "TeamIdentifier=${EXPECTED_TEAM_ID}" <<<"$signature"
  grep -Fq "Authority=${EXPECTED_SIGNING_IDENTITY}" <<<"$signature"
  grep -Eq 'flags=.*runtime' <<<"$signature"
  grep -Eq '^Timestamp=.+$' <<<"$signature"
  if grep -Eq '^Timestamp=(none|)$' <<<"$signature"; then
    echo "$label is missing a secure timestamp" >&2
    return 1
  fi

  entitlements="$work_dir/${label}.entitlements.plist"
  codesign -d --entitlements :- "$app_path" >"$entitlements" 2>/dev/null
  if value=$(/usr/libexec/PlistBuddy -c 'Print :com.apple.security.get-task-allow' "$entitlements" 2>/dev/null); then
    [[ "$value" != "true" ]] || { echo "$label enables get-task-allow" >&2; return 1; }
  fi

  version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app_path/Contents/Info.plist")
  identifier=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app_path/Contents/Info.plist")
  [[ "$version" == "$EXPECTED_VERSION" ]]
  [[ "$identifier" == "ai.alook.desktop" ]]

  local min_system_version
  min_system_version=$(/usr/libexec/PlistBuddy -c 'Print :LSMinimumSystemVersion' "$app_path/Contents/Info.plist")
  [[ "$min_system_version" == "13.3" ]] || {
    echo "$label must set LSMinimumSystemVersion=13.3, got: $min_system_version" >&2
    return 1
  }

  executable=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app_path/Contents/Info.plist")
  architectures=$(lipo -archs "$app_path/Contents/MacOS/$executable")
  [[ "$architectures" == "$binary_arch" ]] || { echo "$label has unexpected architecture: $architectures" >&2; return 1; }

  local cli_shim="$app_path/Contents/MacOS/alook-cli-shim"
  [[ -f "$cli_shim" && ! -L "$cli_shim" && -x "$cli_shim" ]] || {
    echo "$label is missing regular executable Contents/MacOS/alook-cli-shim" >&2
    return 1
  }
  local shim_archs shim_sig shim_ent
  shim_archs=$(lipo -archs "$cli_shim")
  [[ "$shim_archs" == "$binary_arch" ]] || {
    echo "$label alook-cli-shim has unexpected architecture: $shim_archs" >&2
    return 1
  }
  codesign --verify --strict --verbose=2 "$cli_shim"
  shim_sig=$(codesign -dvvv "$cli_shim" 2>&1)
  grep -Fq "TeamIdentifier=${EXPECTED_TEAM_ID}" <<<"$shim_sig"
  grep -Fq "Authority=${EXPECTED_SIGNING_IDENTITY}" <<<"$shim_sig"
  grep -Eq 'flags=.*runtime' <<<"$shim_sig"
  grep -Eq '^Timestamp=.+$' <<<"$shim_sig"
  if grep -Eq '^Timestamp=(none|)$' <<<"$shim_sig"; then
    echo "$label alook-cli-shim is missing a secure timestamp" >&2
    return 1
  fi
  shim_ent="$work_dir/${label}-cli-shim.entitlements.plist"
  codesign -d --entitlements :- "$cli_shim" >"$shim_ent" 2>/dev/null || true
  if value=$(/usr/libexec/PlistBuddy -c 'Print :com.apple.security.get-task-allow' "$shim_ent" 2>/dev/null); then
    [[ "$value" != "true" ]] || { echo "$label alook-cli-shim enables get-task-allow" >&2; return 1; }
  fi

  local app_icon_name app_icon_file app_icon_path app_assets_car
  app_icon_name=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIconName' "$app_path/Contents/Info.plist")
  [[ "$app_icon_name" == "Alook" ]] || {
    echo "$label must set CFBundleIconName=Alook, got: $app_icon_name" >&2
    return 1
  }
  app_icon_file=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIconFile' "$app_path/Contents/Info.plist")
  [[ -n "$app_icon_file" ]] || { echo "$label must set CFBundleIconFile" >&2; return 1; }
  if [[ "$app_icon_file" == *.icns ]]; then
    app_icon_path="$app_path/Contents/Resources/$app_icon_file"
  else
    app_icon_path="$app_path/Contents/Resources/${app_icon_file}.icns"
  fi
  [[ -f "$app_icon_path" && ! -L "$app_icon_path" && -s "$app_icon_path" ]] || {
    echo "$label is missing regular non-empty icon resource: $app_icon_path" >&2
    return 1
  }
  app_assets_car="$app_path/Contents/Resources/Assets.car"
  [[ -f "$app_assets_car" && ! -L "$app_assets_car" && -s "$app_assets_car" ]] || {
    echo "$label is missing regular non-empty Contents/Resources/Assets.car" >&2
    return 1
  }
  node "$repository_root/scripts/ci/release/compile-macos-icon.mjs" \
    --verify-assets-car "$app_assets_car" --app-icon Alook

  local autostart_plist="$app_path/Contents/Library/LaunchAgents/ai.alook.desktop.autostart.plist"
  [[ -f "$autostart_plist" && ! -L "$autostart_plist" && -s "$autostart_plist" ]] || {
    echo "$label is missing regular non-empty autostart LaunchAgent plist: $autostart_plist" >&2
    return 1
  }
  local autostart_label autostart_program autostart_arg1
  local autostart_run autostart_keep autostart_abandon autostart_session
  autostart_label=$(/usr/libexec/PlistBuddy -c 'Print :Label' "$autostart_plist")
  [[ "$autostart_label" == "ai.alook.desktop.autostart" ]] || {
    echo "$label autostart plist Label mismatch: $autostart_label" >&2
    return 1
  }
  autostart_program=$(/usr/libexec/PlistBuddy -c 'Print :BundleProgram' "$autostart_plist")
  [[ "$autostart_program" == "Contents/MacOS/$executable" ]] || {
    echo "$label autostart plist BundleProgram mismatch: $autostart_program" >&2
    return 1
  }
  autostart_arg1=$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:1' "$autostart_plist")
  [[ "$autostart_arg1" == "--autostart-agent" ]] || {
    echo "$label autostart plist missing --autostart-agent arg: $autostart_arg1" >&2
    return 1
  }
  autostart_run=$(/usr/libexec/PlistBuddy -c 'Print :RunAtLoad' "$autostart_plist")
  autostart_keep=$(/usr/libexec/PlistBuddy -c 'Print :KeepAlive' "$autostart_plist")
  autostart_abandon=$(/usr/libexec/PlistBuddy -c 'Print :AbandonProcessGroup' "$autostart_plist")
  autostart_session=$(/usr/libexec/PlistBuddy -c 'Print :LimitLoadToSessionType' "$autostart_plist")
  if [[ "$autostart_run" != "true" || "$autostart_keep" != "false" \
     || "$autostart_abandon" != "true" || "$autostart_session" != "Aqua" ]]; then
    echo "$label autostart plist invalid launchd flags" >&2
    return 1
  fi

  local helper_app="$app_path/Contents/Helpers/Alook Computer Use.app"
  [[ -d "$helper_app" ]] || { echo "$label is missing Helpers/Alook Computer Use.app" >&2; return 1; }
  codesign --verify --deep --strict --verbose=2 "$helper_app"
  local helper_sig helper_id helper_exec helper_ver helper_ui helper_icon helper_archs helper_ent
  helper_sig=$(codesign -dvvv "$helper_app" 2>&1)
  grep -Fq "Identifier=ai.alook.computer-use" <<<"$helper_sig"
  grep -Fq "TeamIdentifier=${EXPECTED_TEAM_ID}" <<<"$helper_sig"
  grep -Fq "Authority=${EXPECTED_SIGNING_IDENTITY}" <<<"$helper_sig"
  grep -Eq 'flags=.*runtime' <<<"$helper_sig"
  grep -Eq '^Timestamp=.+$' <<<"$helper_sig"
  if grep -Eq '^Timestamp=(none|)$' <<<"$helper_sig"; then
    echo "$label computer helper is missing a secure timestamp" >&2
    return 1
  fi
  helper_ent="$work_dir/${label}-helper.entitlements.plist"
  codesign -d --entitlements :- "$helper_app" >"$helper_ent" 2>/dev/null || true
  if value=$(/usr/libexec/PlistBuddy -c 'Print :com.apple.security.get-task-allow' "$helper_ent" 2>/dev/null); then
    [[ "$value" != "true" ]] || { echo "$label computer helper enables get-task-allow" >&2; return 1; }
  fi
  helper_id=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$helper_app/Contents/Info.plist")
  [[ "$helper_id" == "ai.alook.computer-use" ]]
  helper_ver=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$helper_app/Contents/Info.plist")
  [[ "$helper_ver" == "$EXPECTED_VERSION" ]]
  helper_ui=$(/usr/libexec/PlistBuddy -c 'Print :LSUIElement' "$helper_app/Contents/Info.plist")
  [[ "$helper_ui" == "true" ]]
  helper_icon=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIconFile' "$helper_app/Contents/Info.plist")
  [[ "$helper_icon" == "icon.icns" ]] || {
    echo "$label computer helper must set CFBundleIconFile=icon.icns, got: $helper_icon" >&2
    return 1
  }
  local helper_icon_path="$helper_app/Contents/Resources/$helper_icon"
  [[ -f "$helper_icon_path" && ! -L "$helper_icon_path" && -s "$helper_icon_path" ]] || {
    echo "$label computer helper is missing regular non-empty Contents/Resources/$helper_icon" >&2
    return 1
  }
  local helper_icon_name helper_assets_car
  helper_icon_name=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIconName' "$helper_app/Contents/Info.plist")
  [[ "$helper_icon_name" == "AlookComputerUse" ]] || {
    echo "$label computer helper must set CFBundleIconName=AlookComputerUse, got: $helper_icon_name" >&2
    return 1
  }
  helper_assets_car="$helper_app/Contents/Resources/Assets.car"
  [[ -f "$helper_assets_car" && ! -L "$helper_assets_car" && -s "$helper_assets_car" ]] || {
    echo "$label computer helper is missing regular non-empty Contents/Resources/Assets.car" >&2
    return 1
  }
  node "$repository_root/scripts/ci/release/compile-macos-icon.mjs" \
    --verify-assets-car "$helper_assets_car" --app-icon AlookComputerUse
  helper_exec=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$helper_app/Contents/Info.plist")
  [[ -x "$helper_app/Contents/MacOS/$helper_exec" ]]
  helper_archs=$(lipo -archs "$helper_app/Contents/MacOS/$helper_exec")
  grep -qw "arm64" <<<"$helper_archs" && grep -qw "x86_64" <<<"$helper_archs" || {
    echo "$label computer helper must be universal (arm64 + x86_64), got: $helper_archs" >&2
    return 1
  }

  xcrun stapler validate "$app_path"
  spctl --assess --type execute --verbose=4 "$app_path"
}

xcrun stapler validate "$dmg"
spctl --assess --type open --context context:primary-signature --verbose=4 "$dmg"
hdiutil attach "$dmg" -nobrowse -readonly -mountpoint "$mount_dir" -quiet
mounted=1
dmg_apps=("$mount_dir"/*.app)
[[ ${#dmg_apps[@]} -eq 1 && -d "${dmg_apps[0]}" ]] || { echo "DMG must contain exactly one top-level app" >&2; exit 1; }
assert_app "${dmg_apps[0]}" "dmg-app"
hdiutil detach "$mount_dir" -quiet
mounted=0

while IFS= read -r member; do
  [[ "$member" != /* && "$member" != ".." && "$member" != ../* && "$member" != */../* ]] || {
    echo "Updater archive contains an unsafe path: $member" >&2
    exit 1
  }
done < <(tar -tzf "$archive")
tar -xzf "$archive" -C "$archive_dir"
archive_apps=("$archive_dir"/*.app)
[[ ${#archive_apps[@]} -eq 1 && -d "${archive_apps[0]}" ]] || { echo "Updater archive must contain exactly one top-level app" >&2; exit 1; }
assert_app "${archive_apps[0]}" "updater-app"

echo "Verified staged macOS DMG and updater app for $EXPECTED_TARGET."

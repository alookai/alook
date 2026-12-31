set -eu
umask 077
unset NODE_OPTIONS NODE_PATH NODE_INSPECT NODE_INSPECT_RESUME_ON_START

die() {
  printf '%s\n' "ALOOK_SSH_ERR:$1" >&2
  exit "$2"
}

printf '%s\n' '__CONNECTED_MARKER__'
[ -n "${HOME:-}" ] && [ "${HOME#/}" != "$HOME" ] || die install_failed 23

OS=$(uname -s 2>/dev/null || echo unknown)
ARCH=$(uname -m 2>/dev/null || echo unknown)
case "$OS:$ARCH" in
  Linux:x86_64|Linux:amd64) PLATFORM='linux-x64' ;;
  Linux:aarch64|Linux:arm64) PLATFORM='linux-arm64' ;;
  Darwin:x86_64) PLATFORM='darwin-x64' ;;
  Darwin:arm64|Darwin:aarch64) PLATFORM='darwin-arm64' ;;
  *) die unsupported_platform 21 ;;
esac
if [ "$OS" = "Linux" ] && { [ -f /etc/alpine-release ] \
  || (command -v ldd >/dev/null 2>&1 && ldd --version 2>&1 | grep -qi musl); }; then
  die unsupported_platform 21
fi
case "$PLATFORM" in
__TARGET_CASES__  *) die unsupported_platform 21 ;;
esac

DAEMON_VER='__DAEMON_VER__'
NODE_VER='__NODE_VER__'
MIN_SEC_VER='__MIN_SEC_VER__'
MANIFEST_TS='__MANIFEST_TS__'
PUBLISHED_AT='__PUBLISHED_AT__'
DAEMON_URL='__DAEMON_URL__'
DAEMON_FB='__DAEMON_FB__'
DAEMON_SHA='__DAEMON_SHA__'
command -v tar >/dev/null 2>&1 || die install_failed 23

fetch_file() {
  if command -v curl >/dev/null 2>&1; then
    _url="$1"
    _out="$2"
    set -- -fsSL --max-redirs 3 --connect-timeout 15 --max-time 120
    case "$_url" in
      https://*) set -- "$@" --proto =https --proto-redir =https ;;
    esac
    curl "$@" -o "$_out" -- "$_url"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -T 30 -O "$2" -- "$1"
  else
    return 127
  fi
}

verify_sha() {
  if command -v sha256sum >/dev/null 2>&1; then
    _got=$(sha256sum "$1" | awk '{print $1}')
  elif command -v shasum >/dev/null 2>&1; then
    _got=$(shasum -a 256 "$1" | awk '{print $1}')
  elif command -v openssl >/dev/null 2>&1; then
    _got=$(openssl dgst -sha256 "$1" | awk '{print $NF}')
  else
    die install_failed 23
  fi
  [ "$(printf '%s' "$_got" | tr 'A-F' 'a-f')" = "$2" ]
}

download_verified() {
  _dl_ok=0
  for _u in "$1" "$2"; do
    [ -n "$_u" ] || continue
    rm -f "$4"
    if fetch_file "$_u" "$4"; then
      _dl_ok=1
      verify_sha "$4" "$3" && return 0
    fi
  done
  [ "$_dl_ok" = "1" ] && die install_failed 23 || die download_failed 22
}

swap_dir_atomic() {
  _bak="$TMP_WORK/bak-$(basename "$2")"
  [ ! -L "$2" ] || die install_failed 23
  if [ -e "$2" ]; then
    mv "$2" "$_bak" || die install_failed 23
    if ! mv "$1" "$2"; then
      mv "$_bak" "$2" 2>/dev/null || true
      die install_failed 23
    fi
    rm -rf "$_bak" 2>/dev/null || true
  else
    mv "$1" "$2" || die install_failed 23
  fi
}

RUNTIME_ROOT="$HOME/.alook/runtime"
for d in "$HOME/.alook" "$RUNTIME_ROOT" "$RUNTIME_ROOT/node" "$RUNTIME_ROOT/slots" "$RUNTIME_ROOT/staging"; do
  [ ! -L "$d" ] || die install_failed 23
  mkdir -p "$d"
  chmod 700 "$d"
done
if command -v mktemp >/dev/null 2>&1; then
  TMP_WORK=$(mktemp -d "$RUNTIME_ROOT/staging/ssh-XXXXXX") || die install_failed 23
else
  TMP_WORK="$RUNTIME_ROOT/staging/ssh-$$"
  [ ! -L "$TMP_WORK" ] || die install_failed 23
  rm -rf "$TMP_WORK"
  mkdir -m 0700 "$TMP_WORK" || die install_failed 23
fi
chmod 700 "$TMP_WORK"
cleanup() {
  rm -rf "$TMP_WORK" 2>/dev/null || true
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM
trap 'cleanup; exit 129' HUP

NODE_DIR="$RUNTIME_ROOT/node/v$NODE_VER"
NODE_BIN="$NODE_DIR/bin/node"
[ ! -L "$NODE_DIR" ] && [ ! -L "$NODE_BIN" ] || die install_failed 23
if [ ! -x "$NODE_BIN" ] || [ "$("$NODE_BIN" --version 2>/dev/null || true)" != "v$NODE_VER" ]; then
  download_verified "$NODE_URL" "$NODE_FB" "$NODE_SHA" "$TMP_WORK/node.tar.gz"
  TOP=$(tar -tzf "$TMP_WORK/node.tar.gz" | head -n 1 | cut -d/ -f1)
  case "$TOP" in
    ''|.|*..*|*/*|-*|*[\*\?\[]*) die install_failed 23 ;;
  esac
  NODE_RAW="$TMP_WORK/node-raw"
  NODE_STAGE="$TMP_WORK/node-stage"
  mkdir -p "$NODE_RAW" "$NODE_STAGE/bin"
  tar -xzof "$TMP_WORK/node.tar.gz" -C "$NODE_RAW" "$TOP/bin/node" || die install_failed 23
  tar -xzof "$TMP_WORK/node.tar.gz" -C "$NODE_RAW" "$TOP/LICENSE" 2>/dev/null || true
  cp "$NODE_RAW/$TOP/bin/node" "$NODE_STAGE/bin/node"
  chmod 700 "$NODE_STAGE/bin/node"
  [ -f "$NODE_RAW/$TOP/LICENSE" ] && cp "$NODE_RAW/$TOP/LICENSE" "$NODE_STAGE/LICENSE"
  chmod -R go-rwx "$NODE_STAGE"
  [ "$("$NODE_STAGE/bin/node" --version 2>/dev/null || true)" = "v$NODE_VER" ] || die install_failed 23
  swap_dir_atomic "$NODE_STAGE" "$NODE_DIR"
fi

SLOT_DIR="$RUNTIME_ROOT/slots/$DAEMON_VER"
SLOT_ENTRY="$SLOT_DIR/dist/cli/index.js"
REUSED='0'
[ ! -L "$SLOT_DIR" ] && [ ! -L "$SLOT_ENTRY" ] || die install_failed 23
probe_slot_ver() {
  "$NODE_BIN" --use-system-ca "$1" --version 2>/dev/null | sed 's/^v//' || true
}
if [ -f "$SLOT_ENTRY" ] && [ -f "$SLOT_DIR/package.json" ] \
  && [ -f "$SLOT_DIR/dist/assets/quickjs/package.json" ] \
  && [ "$(probe_slot_ver "$SLOT_ENTRY")" = "$DAEMON_VER" ]; then
  REUSED='1'
else
  download_verified "$DAEMON_URL" "$DAEMON_FB" "$DAEMON_SHA" "$TMP_WORK/daemon.tar.gz"
  SLOT_STAGE="$TMP_WORK/slot-stage"
  mkdir -p "$SLOT_STAGE"
  tar -xzof "$TMP_WORK/daemon.tar.gz" -C "$SLOT_STAGE" || die install_failed 23
  chmod -R go-rwx "$SLOT_STAGE"
  [ -f "$SLOT_STAGE/package.json" ] && [ -f "$SLOT_STAGE/dist/cli/index.js" ] \
    && [ -f "$SLOT_STAGE/dist/assets/quickjs/package.json" ] \
    && [ "$(probe_slot_ver "$SLOT_STAGE/dist/cli/index.js")" = "$DAEMON_VER" ] || die install_failed 23
  swap_dir_atomic "$SLOT_STAGE" "$SLOT_DIR"
fi

"$NODE_BIN" - "$RUNTIME_ROOT" "$NODE_VER" "$DAEMON_VER" \
  "$MIN_SEC_VER" "$MANIFEST_TS" "$PUBLISHED_AT" <<'ALOOK_COMMIT_JS_EOF' || die install_failed 23
__COMMIT_CURRENT_JSON_JS__
ALOOK_COMMIT_JS_EOF

[ "$REUSED" = "1" ] && printf '%s\n' '__REUSED_MARKER__'
printf '%s\n' '__OK_MARKER__'

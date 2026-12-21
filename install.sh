#!/usr/bin/env bash
# Installs Ouh Llama for the current user (no sudo). Adapted from an earlier Electron app install.sh.
#   ~/.local/lib/local-chat/                         packaged app (Electron + app.asar)
#   ~/.local/bin/local-chat                          launcher script
#   ~/.local/share/applications/local-chat.desktop   menu entry (StartupWMClass=local-chat, the Wayland app ID)
#   ~/.local/share/icons/hicolor/*/apps/local-chat.*  icons
#   ~/.local/lib/local-chat-python/                  Agent mode's own Python venv (PDF, Word, PowerPoint, Excel)
# Chats stay in ~/.local/share/local-chat and are never touched by any option here.
#
# Usage: ./install.sh [option]
#   (none)                   npm ci, unit tests, package, install. The old GTK launcher is left as it is.
#   --no-build               install the build already in out/ (skips npm ci, tests and packaging)
#   --replace-old-launcher   also back up the old GTK launcher (local-ollama-chat.desktop) and point it at the new
#                            app, hidden from the menu so only one "Ouh Llama" shows
# --no-build and --replace-old-launcher can be combined.
#   --rollback               undo the swap: restore the old launcher from its backup, remove the new app, entry,
#                            launcher and icons
#   --uninstall              remove the new app, entry, launcher and icons (the old launcher is not restored)
set -euo pipefail
cd "$(dirname "$0")"

APP=local-chat
LIB="$HOME/.local/lib/$APP"
BIN="$HOME/.local/bin/$APP"
APPS="$HOME/.local/share/applications"
DESKTOP="$APPS/$APP.desktop"
ICONS="$HOME/.local/share/icons/hicolor"
OLD_ENTRY="$APPS/local-ollama-chat.desktop"
BACKUP="$HOME/.local/share/local-chat-launcher-backup"
OLD_OPT="$HOME/.local/opt/local-chat" # the hand-copied Day 10 build, replaced by $LIB
BUILT="out/Ouh Llama-linux-x64"
SIZES="16 24 32 48 64 128 256 512"
PYDIR="$HOME/.local/lib/local-chat-python"
# Keep in step with PY_PACKAGES in src/main/agent-tools.cjs.
PY_PACKAGES="fpdf2 python-docx python-pptx openpyxl matplotlib pillow"

say() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31mxx\033[0m %s\n' "$*" >&2; exit 1; }
refresh() {
  command -v update-desktop-database >/dev/null && update-desktop-database "$APPS" 2>/dev/null || true
  command -v gtk-update-icon-cache >/dev/null && gtk-update-icon-cache -q -t "$ICONS" 2>/dev/null || true
}
remove_new() {
  rm -rf "$LIB" "$LIB.new" "$BIN" "$DESKTOP" "$PYDIR"
  for s in $SIZES; do rm -f "$ICONS/${s}x${s}/apps/$APP.png"; done
  rm -f "$ICONS/scalable/apps/$APP.svg"
}

case "${1:-}" in
  --uninstall)
    remove_new
    # The hidden redirect made by --replace-old-launcher would now point at nothing: remove it (its backup stays).
    [[ -f "$OLD_ENTRY" ]] && grep -q "^Exec=\"$LIB/$APP\"" "$OLD_ENTRY" && rm -f "$OLD_ENTRY"
    refresh
    say "Removed Ouh Llama. Your chats stay in ~/.local/share/$APP."
    exit 0 ;;
  --rollback)
    [[ -f "$BACKUP/local-ollama-chat.desktop" ]] || die "No backup of the old launcher in $BACKUP: nothing to roll back to."
    remove_new
    mkdir -p "$APPS"
    cp -p "$BACKUP/local-ollama-chat.desktop" "$OLD_ENTRY"
    refresh
    say "Rolled back: the old launcher ($OLD_ENTRY) is restored; the new app and its entry are removed."
    say "Your chats stay in ~/.local/share/$APP."
    exit 0 ;;
esac
NO_BUILD=0 REPLACE=0
for arg in "$@"; do
  case "$arg" in
    --no-build) NO_BUILD=1 ;;
    --replace-old-launcher) REPLACE=1 ;;
    *) die "Unknown option: $arg (see the top of install.sh)" ;;
  esac
done

if (( ! NO_BUILD )); then
  command -v node >/dev/null || die "Node.js is not on PATH. Install Node 24 with fnm: fnm install 24 && fnm default 24"
  major=$(node -p 'process.versions.node.split(".")[0]')
  (( major >= 24 )) || die "Node $(node -v) is too old; need 24 or newer (fnm use 24)."
  say "Installing dependencies (npm ci)"
  npm ci --no-audit --no-fund
  say "Running unit tests"
  npm test --silent >/dev/null || die "Unit tests failed: run npm test to see why. Nothing was installed."
  say "Packaging for Linux x64"
  rm -rf "$BUILT"
  npx electron-forge package --platform=linux --arch=x64 >/dev/null
fi
[[ -x "$BUILT/$APP" ]] || die "No packaged app at $BUILT/$APP (run ./install.sh without --no-build)."

say "Installing to $LIB"
mkdir -p "$(dirname "$LIB")"
rm -rf "$LIB.new"
cp -a "$BUILT" "$LIB.new"
rm -rf "$LIB"
mv "$LIB.new" "$LIB"

mkdir -p "$(dirname "$BIN")" "$APPS"
cat > "$BIN" <<EOF
#!/bin/sh
# Ouh Llama launcher (installed by install.sh). Runs as you, with your normal file permissions.
exec "$LIB/$APP" "\$@"
EOF
chmod 755 "$BIN"
for s in $SIZES; do install -D -m 644 "assets/icons/$s.png" "$ICONS/${s}x${s}/apps/$APP.png"; done
install -D -m 644 assets/icon.svg "$ICONS/scalable/apps/$APP.svg"
cat > "$DESKTOP" <<EOF
[Desktop Entry]
Type=Application
Name=Ouh Llama
GenericName=AI Chat
Comment=Chat with the Ollama models on this computer
Exec="$LIB/$APP"
TryExec=$LIB/$APP
Icon=$APP
Terminal=false
Categories=Utility;
Keywords=ollama;llm;ai;chat;qwen;
StartupWMClass=$APP
StartupNotify=true
SingleMainWindow=true
EOF
chmod 644 "$DESKTOP"

# Agent mode makes PDF, Word, PowerPoint and Excel files with this venv. If it fails here (no network, no
# python3-venv), the app tries again the first time a script runs, so it is not fatal.
if [[ -f "$PYDIR/.ouh-ready" && -x "$PYDIR/bin/python" ]]; then
  say "Agent Python already set up in $PYDIR"
elif command -v python3 >/dev/null; then
  say "Setting up Agent Python in $PYDIR (about 60 MB)"
  rm -f "$PYDIR/.ouh-ready"
  if python3 -m venv "$PYDIR" && "$PYDIR/bin/pip" install -q --disable-pip-version-check $PY_PACKAGES; then
    touch "$PYDIR/.ouh-ready"
  else
    say "Note: Agent Python could not be set up now (needs python3-venv and network); the app retries on first use."
  fi
else
  say "Note: python3 not found; Agent mode cannot make PDF, Word, PowerPoint or Excel files until it is installed."
fi

if (( REPLACE )); then
  if [[ -f "$OLD_ENTRY" ]] && ! grep -q "^Exec=\"$LIB/$APP\"" "$OLD_ENTRY"; then
    mkdir -p "$BACKUP"
    [[ -f "$BACKUP/local-ollama-chat.desktop" ]] || cp -p "$OLD_ENTRY" "$BACKUP/local-ollama-chat.desktop"
    say "Old launcher backed up to $BACKUP"
  fi
  if [[ -f "$BACKUP/local-ollama-chat.desktop" ]]; then
    # Anything that still opens the old entry (a pinned launcher, a shortcut) now opens the new app; hidden from
    # the menu so only one Ouh Llama shows. ./install.sh --rollback puts the backup back.
    cat > "$OLD_ENTRY" <<EOF
[Desktop Entry]
Type=Application
Name=Ouh Llama
Comment=Replaced by the Ouh Llama desktop app (backup in $BACKUP)
Exec="$LIB/$APP"
Icon=$APP
Terminal=false
NoDisplay=true
StartupWMClass=$APP
EOF
    say "Old launcher now opens the new app (hidden from the menu)"
  else
    say "No old GTK launcher found: nothing to replace"
  fi
fi

if [[ -d "$OLD_OPT" && -x "$OLD_OPT/$APP" ]]; then
  rm -rf "$OLD_OPT"
  say "Removed the earlier hand-installed copy in $OLD_OPT (replaced by $LIB)"
fi
refresh
command -v desktop-file-validate >/dev/null && desktop-file-validate "$DESKTOP"

say "Installed. Open Ouh Llama from the app menu, or run: $APP"
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) say "Note: ~/.local/bin is not on PATH in this shell.";; esac

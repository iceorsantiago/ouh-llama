#!/usr/bin/env bash
# Checks what Ouh Llama depends on and says what to do about anything missing. Changes nothing (Ollama is only
# probed over loopback). Adapted from an earlier Electron app doctor.sh.
cd "$(dirname "$0")" || exit 1
ok() { printf '  \033[32m✔\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
bad() { printf '  \033[31m✘\033[0m %s\n' "$*"; PROBLEMS=$((PROBLEMS + 1)); }
PROBLEMS=0
APP=local-chat
DATA="${XDG_DATA_HOME:-$HOME/.local/share}/$APP"
STATE="${XDG_STATE_HOME:-$HOME/.local/state}/$APP"
LIB="$HOME/.local/lib/$APP"
DESKTOP="$HOME/.local/share/applications/$APP.desktop"
OLD_ENTRY="$HOME/.local/share/applications/local-ollama-chat.desktop"
BACKUP="$HOME/.local/share/local-chat-launcher-backup/local-ollama-chat.desktop"
OLLAMA="http://127.0.0.1:11434"

echo "System"
. /etc/os-release 2>/dev/null && ok "$PRETTY_NAME, $(uname -m), session: ${XDG_SESSION_TYPE:-?} / ${XDG_CURRENT_DESKTOP:-?}"
if command -v node >/dev/null; then
  v=$(node -p 'process.versions.node.split(".")[0]'); (( v >= 24 )) && ok "Node $(node -v) (only needed to build)" || warn "Node $(node -v) is too old to build (need 24+): fnm use 24"
else warn "Node.js not on PATH (only needed to build): fnm install 24"; fi
[[ -d node_modules/electron ]] && ok "Electron $(node -p 'require("electron/package.json").version' 2>/dev/null) in the checkout (its binary downloads on first run)" || warn "checkout dependencies not installed: npm ci"

echo "Installed app"
if [[ -x "$LIB/$APP" ]]; then ok "app: $LIB ($(cat "$LIB/version" 2>/dev/null | sed 's/^/Electron /'))"; else bad "not installed: ./install.sh"; fi
if [[ -f "$DESKTOP" ]]; then
  grep -q "^StartupWMClass=$APP$" "$DESKTOP" && ok "menu entry: $DESKTOP (StartupWMClass=$APP)" || bad "menu entry lacks StartupWMClass=$APP: ./install.sh --no-build"
  grep -q "^Exec=\"$LIB/$APP\"" "$DESKTOP" || bad "menu entry does not start $LIB/$APP: ./install.sh --no-build"
  if command -v desktop-file-validate >/dev/null; then out=$(desktop-file-validate "$DESKTOP" 2>&1) && ok "entry is valid (desktop-file-validate)" || bad "entry problems: $out"; fi
else bad "no menu entry: ./install.sh --no-build"; fi
[[ -f "$HOME/.local/share/icons/hicolor/256x256/apps/$APP.png" && -f "$HOME/.local/share/icons/hicolor/scalable/apps/$APP.svg" ]] && ok "icons installed (hicolor 16–512 px + scalable)" || warn "icons missing: ./install.sh --no-build"
[[ -x "$HOME/.local/bin/$APP" ]] && ok "launcher: ~/.local/bin/$APP" || warn "no ~/.local/bin/$APP launcher"
[[ -d "$HOME/.local/opt/$APP" ]] && warn "an older hand-installed copy is still in ~/.local/opt/$APP (./install.sh removes it)"

echo "Old GTK launcher"
if [[ -f "$OLD_ENTRY" ]]; then
  if grep -q "^Exec=\"$LIB/$APP\"" "$OLD_ENTRY"; then ok "local-ollama-chat.desktop points to the new app (hidden)"; else ok "local-ollama-chat.desktop still opens the GTK prototype"; fi
else ok "local-ollama-chat.desktop not present"; fi
[[ -f "$BACKUP" ]] && ok "backup kept for ./install.sh --rollback: $BACKUP" || warn "no backup of the old launcher (needed only for --rollback)"

echo "Data"
if [[ -d "$DATA" ]]; then
  mode=$(stat -c %a "$DATA"); [[ "$mode" == 700 ]] && ok "data folder: $DATA (0700)" || bad "data folder is $mode, expected 700: chmod 700 '$DATA'"
  n=$(find "$DATA/conversations" -maxdepth 1 -name '*.json' 2>/dev/null | wc -l); ok "$n saved chats, $(find "$DATA/images" -type f 2>/dev/null | wc -l) images, $(find "$DATA/snapshots" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l) daily snapshots"
  loose=$(find "$DATA" -type f ! -perm 600 2>/dev/null | head -3); [[ -z "$loose" ]] && ok "every data file is 0600" || bad "files readable by others: $loose (chmod 600 them)"
else warn "no data folder yet (created with the first chat): $DATA"; fi
[[ -f "$STATE/logs/main.log" ]] && ok "log: $STATE/logs/main.log ($(stat -c %s "$STATE/logs/main.log") bytes; metadata only, never prompts)" || warn "no log yet: $STATE/logs/main.log"

echo "Agent Python"
PYDIR="$HOME/.local/lib/local-chat-python"
if [[ -f "$PYDIR/.ouh-ready" && -x "$PYDIR/bin/python" ]]; then
  if mods=$("$PYDIR/bin/python" -c 'import fpdf, docx, pptx, openpyxl, matplotlib, PIL; print("fpdf2", fpdf.__version__)' 2>&1); then ok "$PYDIR ($mods, python-docx, python-pptx, openpyxl, matplotlib, Pillow)"
  else warn "$PYDIR is missing packages: rm -rf '$PYDIR' && ./install.sh --no-build"; fi
elif command -v python3 >/dev/null; then warn "not set up yet (./install.sh --no-build does it; the app also does it on first use)"
else warn "python3 not found: Agent mode cannot make PDF, Word, PowerPoint or Excel files"; fi

echo "Ollama"
command -v ollama >/dev/null && ok "ollama binary: $(command -v ollama)" || warn "ollama not on PATH"
if ver=$(curl -fsS --noproxy '*' -m 3 "$OLLAMA/api/version" 2>/dev/null); then
  ok "running at $OLLAMA ($ver)"
  tags=$(curl -fsS --noproxy '*' -m 3 "$OLLAMA/api/tags")
  for m in qwen3.5:2b qwen3.5:4b qwen3.5:9b; do
    grep -q "\"$m\"" <<<"$tags" && ok "model $m installed" || bad "model $m missing: ollama pull $m (or Install it from Ouh Llama)"
  done
else
  bad "Ollama is not reachable at $OLLAMA: sudo systemctl start ollama (Ouh Llama still opens and shows your chats)"
fi
command -v nvidia-smi >/dev/null && ok "GPU: $(nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader 2>/dev/null)"

if command -v niri >/dev/null && niri msg version >/dev/null 2>&1; then
  echo "Desktop (niri)"
  if niri msg windows 2>/dev/null | grep -q "App ID: \"$APP\""; then ok "a Ouh Llama window is open with app ID $APP"; else ok "no Ouh Llama window open now (app ID will be $APP)"; fi
fi

echo
(( PROBLEMS == 0 )) && echo "No problems found." || echo "$PROBLEMS problem(s) found: see the ✘ lines."
exit $(( PROBLEMS > 0 ))

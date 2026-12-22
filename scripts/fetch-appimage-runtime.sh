#!/usr/bin/env bash
# Downloads the AppImage type2 runtime at a pinned release and checks its SHA256, so the
# AppImage build never pulls the moving "continuous" runtime. Used by `npm run make`.
set -euo pipefail

TAG=20251108
SHA256=2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d
DEST="$(dirname "$0")/../out/appimage-runtime/runtime-x86_64"

if [ -f "$DEST" ] && echo "$SHA256  $DEST" | sha256sum -c --status; then
    exit 0
fi
mkdir -p "$(dirname "$DEST")"
curl -fsSL --retry 3 -o "$DEST.tmp" "https://github.com/AppImage/type2-runtime/releases/download/$TAG/runtime-x86_64"
echo "$SHA256  $DEST.tmp" | sha256sum -c --quiet
mv "$DEST.tmp" "$DEST"

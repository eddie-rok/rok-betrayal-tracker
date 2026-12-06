#!/usr/bin/env bash
# Build the load-unpacked zip for the Chrome Web Store / "Load unpacked" flow.
# Usage: bash tools/package.sh
set -euo pipefail

cd "$(dirname "$0")/.."

VERSION=$(node -e "process.stdout.write(require('./manifest.json').version)")
NAME="rok-betrayal-tracker-v${VERSION}"
OUT_DIR="dist"
OUT="${OUT_DIR}/${NAME}.zip"

FILES=(
  manifest.json
  background.js
  content.js
  styles.css
  popup.html
  popup.css
  popup.js
  LICENSE
)

for f in "${FILES[@]}"; do
  [ -f "$f" ] || { echo "missing $f" >&2; exit 1; }
done

mkdir -p "$OUT_DIR"
rm -f "$OUT"

if command -v zip >/dev/null 2>&1; then
  zip -q -X "$OUT" "${FILES[@]}"
else
  # Windows without zip.exe: let PowerShell do it, from a staging folder so the
  # archive has no extra top-level directory.
  STAGE="$(mktemp -d)"
  cp "${FILES[@]}" "$STAGE"/
  powershell.exe -NoProfile -Command \
    "Compress-Archive -Path '$(cygpath -w "$STAGE")\\*' -DestinationPath '$(cygpath -w "$OUT")' -Force"
  rm -rf "$STAGE"
fi

echo "built $OUT"
unzip -l "$OUT" 2>/dev/null || true

#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

TARGET_DIR="${1:-}"
if [ -z "$TARGET_DIR" ]; then
  if [ -n "${TARGET_BUILD_DIR:-}" ] && [ -n "${UNLOCALIZED_RESOURCES_FOLDER_PATH:-}" ]; then
    TARGET_DIR="${TARGET_BUILD_DIR}/${UNLOCALIZED_RESOURCES_FOLDER_PATH}/daemon"
  else
    echo "Usage: $0 <target-daemon-dir>" >&2
    echo "Or invoke from Xcode with TARGET_BUILD_DIR and UNLOCALIZED_RESOURCES_FOLDER_PATH set." >&2
    exit 1
  fi
fi

# Safety guard against destructive paths
CLEAN_TARGET="${TARGET_DIR%/}"
[ -z "$CLEAN_TARGET" ] && CLEAN_TARGET="/"
HOME_CLEAN="${HOME%/}"

if [ -z "$TARGET_DIR" ] || [ "$CLEAN_TARGET" = "/" ] || [ "$CLEAN_TARGET" = "$HOME_CLEAN" ]; then
  echo "Error: refusing unsafe TARGET_DIR '$TARGET_DIR'." >&2
  exit 1
fi

REQUIRED_ARTIFACTS=(
  "$REPO_ROOT/dist/app/cli.js"
  "$REPO_ROOT/packages/policy/dist/index.js"
  "$REPO_ROOT/packages/smartflow-core/dist/index.js"
  "$REPO_ROOT/packages/smartflow-adapters/dist/index.js"
  "$REPO_ROOT/apps/smartflow-cli/dist/index.js"
  "$REPO_ROOT/extensions/pi/agent-pulse-beacon.ts"
  "$REPO_ROOT/extensions/antigravity-keepalive/plugin.json"
  "$REPO_ROOT/extensions/antigravity-keepalive/sidecars/keepalive/keepalive-sidecar.mjs"
)

for artifact in "${REQUIRED_ARTIFACTS[@]}"; do
  if [ ! -f "$artifact" ]; then
    echo "Error: missing compiled runtime artifact: $artifact" >&2
    echo "Run 'npm run build' in '$REPO_ROOT' before building/staging Vigil.app." >&2
    exit 1
  fi
done

rm -rf "$TARGET_DIR"
mkdir -p \
  "$TARGET_DIR/dist" \
  "$TARGET_DIR/apps/smartflow-cli/dist" \
  "$TARGET_DIR/extensions/pi" \
  "$TARGET_DIR/extensions/antigravity-keepalive" \
  "$TARGET_DIR/node_modules/@agentpulse/policy/dist" \
  "$TARGET_DIR/node_modules/@smartflow/core/dist" \
  "$TARGET_DIR/node_modules/@smartflow/adapters/dist"

cp "$REPO_ROOT/package.json" "$TARGET_DIR/package.json"
rsync -aL --exclude='*.tsbuildinfo' --exclude='*.map' --exclude='.DS_Store' \
  "$REPO_ROOT/dist/" "$TARGET_DIR/dist/"

cp "$REPO_ROOT/apps/smartflow-cli/package.json" "$TARGET_DIR/apps/smartflow-cli/package.json"
rsync -aL --exclude='*.tsbuildinfo' --exclude='*.map' --exclude='.DS_Store' \
  "$REPO_ROOT/apps/smartflow-cli/dist/" "$TARGET_DIR/apps/smartflow-cli/dist/"

rsync -aL --exclude='*.tsbuildinfo' --exclude='.DS_Store' \
  "$REPO_ROOT/extensions/pi/" "$TARGET_DIR/extensions/pi/"

rsync -aL --exclude='*.tsbuildinfo' --exclude='.DS_Store' \
  "$REPO_ROOT/extensions/antigravity-keepalive/" "$TARGET_DIR/extensions/antigravity-keepalive/"

cp "$REPO_ROOT/packages/policy/package.json" "$TARGET_DIR/node_modules/@agentpulse/policy/package.json"
rsync -aL --exclude='*.tsbuildinfo' --exclude='*.map' --exclude='.DS_Store' \
  "$REPO_ROOT/packages/policy/dist/" "$TARGET_DIR/node_modules/@agentpulse/policy/dist/"

cp "$REPO_ROOT/packages/smartflow-core/package.json" "$TARGET_DIR/node_modules/@smartflow/core/package.json"
rsync -aL --exclude='*.tsbuildinfo' --exclude='*.map' --exclude='.DS_Store' \
  "$REPO_ROOT/packages/smartflow-core/dist/" "$TARGET_DIR/node_modules/@smartflow/core/dist/"

cp "$REPO_ROOT/packages/smartflow-adapters/package.json" "$TARGET_DIR/node_modules/@smartflow/adapters/package.json"
rsync -aL --exclude='*.tsbuildinfo' --exclude='*.map' --exclude='.DS_Store' \
  "$REPO_ROOT/packages/smartflow-adapters/dist/" "$TARGET_DIR/node_modules/@smartflow/adapters/dist/"

FILE_COUNT="$(find "$TARGET_DIR" -type f | wc -l | tr -d ' ')"
BUNDLE_SIZE="$(du -sh "$TARGET_DIR" | awk '{print $1}')"
echo "Staged Vigil daemon bundle: $TARGET_DIR ($FILE_COUNT files, $BUNDLE_SIZE)"

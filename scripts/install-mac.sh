#!/usr/bin/env bash
# 打包 Triumvir 并安装到 /Applications（npm run dist）
#
# 1. 类型检查 → 构建 → electron-builder 打包到 dist/
# 2. 签名：本机有 Developer ID 证书时由 electron-builder 直接签名并做严格校验（本地安装默认不公证）；
#    无证书时退回 ad-hoc 临时签名（arm64 上未签名的 App 无法启动），绝不用 ad-hoc 覆盖有效 Developer ID 签名。
# 3. 原子替换安装：先复制到隐藏的临时目录，再用 mv 换入。
#    正在运行的 Triumvir 不会被打断（它继续使用已打开的旧文件），重启后生效。
#    因此可以在 Triumvir 里让 Agent 自己运行这个脚本。
# 4. 删除 dist/ 并从 LaunchServices 注销，避免启动台 / Spotlight 里出现两个 Triumvir。
#
# 环境变量：
#   INSTALL_DIR             覆盖安装目录（默认 /Applications，测试时可指向临时目录）
#   TRIUMVIR_SIGN_IDENTITY  覆盖签名身份（默认 Developer ID Application: Leslie Huang (BD89BV2WDJ)）
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
INSTALL_DIR="${INSTALL_DIR:-/Applications}"
APP_NAME="Triumvir.app"
BUILT="$ROOT/dist/mac-arm64/$APP_NAME"
TARGET="$INSTALL_DIR/$APP_NAME"
NEW="$INSTALL_DIR/.$APP_NAME.new"
OLD="$INSTALL_DIR/.$APP_NAME.old"
LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister

cd "$ROOT"

echo "▸ 类型检查"
npm run --silent typecheck

SIGN_ID="$(node "$ROOT/scripts/mac-sign.mjs" detect)"

echo "▸ 构建并打包"
rm -rf dist
npm run build
CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac dir -c.mac.identity=null
[ -d "$BUILT" ] || { echo "✗ 没有找到打包结果：$BUILT" >&2; exit 1; }

if [ -n "$SIGN_ID" ]; then
  echo "▸ 使用 Developer ID 签名并校验（本地安装默认不公证）：$SIGN_ID"
  node "$ROOT/scripts/mac-sign.mjs" sign-app "$BUILT"
else
  echo "▸ 未检测到 Developer ID 证书，执行临时签名（ad-hoc）"
  node "$ROOT/scripts/mac-sign.mjs" adhoc-app "$BUILT"
fi

echo "▸ 安装到 $TARGET"
rm -rf "$NEW" "$OLD"
ditto "$BUILT" "$NEW"
xattr -cr "$NEW"
if [ -d "$TARGET" ]; then
  mv "$TARGET" "$OLD"
fi
if ! mv "$NEW" "$TARGET"; then
  echo "✗ 替换安装失败，正在恢复旧版 $TARGET" >&2
  if [ -d "$OLD" ] && [ ! -e "$TARGET" ]; then
    mv "$OLD" "$TARGET" || true
  fi
  rm -rf "$NEW"
  exit 1
fi
rm -rf "$OLD"

echo "▸ 清理 dist/ 并刷新应用索引"
"$LSREGISTER" -u "$BUILT" >/dev/null 2>&1 || true
rm -rf "$ROOT/dist"
"$LSREGISTER" -f "$TARGET" >/dev/null 2>&1 || true

VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$TARGET/Contents/Info.plist" 2>/dev/null || echo '?')"
echo "✓ 已安装 Triumvir $VERSION（$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo 'no git')）→ $TARGET"
if pgrep -f "$TARGET/Contents/MacOS/" >/dev/null 2>&1; then
  echo "  Triumvir 正在运行：退出后重新打开即可使用新版本。"
fi

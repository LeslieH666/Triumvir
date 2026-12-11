#!/usr/bin/env bash
# 在局域网 Windows 机器上远程构建并冒烟测试 Triumvir（npm run test:win）
#
# 1. 打包当前工作区源码（不含 node_modules / out / dist / .git），scp 到 Windows 并解压
#    远端会先删除 src/ 等源码目录，保证与本地一致；node_modules 保留以复用
# 2. package-lock.json 有变化（或首次）时执行 npm ci
# 3. npm run typecheck、npm run build
# 4. --gui：通过“交互式”计划任务把 Electron 启动到 Windows 桌面（SSH 会话没有桌面），
#    等待后截屏，把截图和 Electron 日志拉回 .win-test/<目录名>/
#    --view <chat|canvas|design>：配合 --gui 使用。启动时额外开 DevTools 端口（只监听 127.0.0.1），
#    等待后由 scripts/win-set-view.ps1 预置 persisted 的 mainView 并刷新，再截图；不传时行为不变
#    --dist：额外执行 electron-builder --win，并把安装包拉回 .win-test/<目录名>/
#
# 前提：~/.ssh/config 中有 Host win（免密），Windows 用户保持登录在桌面
# 环境变量：
#   WIN_HOST        SSH 主机别名，默认 win
#   WIN_DIR         远端目录，默认 D:\triumvir（测试机 C 盘空间紧张，统一放 D 盘）；
#                   多人并行测试时各用一个目录，如 D:\triumvir-fe；npm 缓存、临时文件、electron-builder 缓存放在 <WIN_DIR>-cache
#   GUI_WAIT        启动后等待截图的秒数，默认 15
#   WIN_VERSION     可选：覆盖打包版本号（仅修改远端副本，不改本机 package.json）
#   WIN_CHANNEL     可选：更新通道（stable | beta），用于 electron-builder publish channel（beta 时生成 beta.yml）
#   WIN_PUBLISH_URL 可选：generic publish URL（默认 http://127.0.0.1:47900/<channel>）
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOST="${WIN_HOST:-win}"
DIR="${WIN_DIR:-D:\\triumvir}"
WAIT="${GUI_WAIT:-15}"
WIN_VERSION="${WIN_VERSION:-}"
WIN_CHANNEL="${WIN_CHANNEL:-}"
WIN_PUBLISH_URL="${WIN_PUBLISH_URL:-}"
NAME="$(basename "${DIR//\\//}")"
OUT="$ROOT/.win-test/$NAME"
GUI=0; DIST=0; VIEW=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --gui) GUI=1; shift ;;
    --view) VIEW="${2:-}"; shift 2 ;;
    --dist) DIST=1; shift ;;
    --version) WIN_VERSION="${2:-}"; shift 2 ;;
    --channel) WIN_CHANNEL="${2:-}"; shift 2 ;;
    --publish-url) WIN_PUBLISH_URL="${2:-}"; shift 2 ;;
    *) echo "未知参数：$1（可用 --gui --view <chat|canvas|design> --dist --version <ver> --channel <ch> --publish-url <url>）" >&2; exit 2 ;;
  esac
done
case "$VIEW" in
  ''|chat|canvas|design) ;;
  *) echo "--view 只支持 chat / canvas / design" >&2; exit 2 ;;
esac
if [ -n "$VIEW" ] && [ "$GUI" != 1 ]; then echo "--view 需要和 --gui 一起使用" >&2; exit 2; fi
DIR_FWD="/${DIR//\\//}"          # scp 路径形式：/C:/triumvir
TASK="TriumvirSmoke-$NAME"
# 每个目录一个独立的 MCP 端口（47900-47999），避免多个实例同时运行时 EADDRINUSE
PORT=$((47900 + $(printf '%s' "$NAME" | cksum | cut -d' ' -f1) % 100))
CDP_PORT=$((PORT + 1000))   # --view 用的 DevTools 端口（48900-48999）
mkdir -p "$OUT"

# 远端执行 PowerShell 脚本：写入本地临时文件 → scp → 执行，避免多层引号转义
# 必须带 UTF-8 BOM，否则 Windows PowerShell 5.1 按 GBK 解析，中文字符串会破坏语法
remote_ps() {
  local tmp; tmp="$(mktemp -t triumvir-ps).ps1"
  printf '\xEF\xBB\xBF%s\n' "\$ErrorActionPreference='Stop'; \$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8" > "$tmp"
  cat >> "$tmp" <<EOF
# 缓存放在项目目录之外（${DIR}-cache）：放在项目内会让 electron-builder 加载 ESM 时出错
foreach (\$d in 'npm','tmp','electron-builder','electron') { New-Item -ItemType Directory -Force -Path (Join-Path '$DIR-cache' \$d) | Out-Null }
\$env:npm_config_cache='$DIR-cache\\npm'; \$env:TEMP='$DIR-cache\\tmp'; \$env:TMP='$DIR-cache\\tmp'
\$env:ELECTRON_BUILDER_CACHE='$DIR-cache\\electron-builder'; \$env:ELECTRON_CACHE='$DIR-cache\\electron'
EOF
  cat >> "$tmp"
  scp -q "$tmp" "$HOST:$DIR_FWD/.remote.ps1"
  rm -f "$tmp"
  ssh "$HOST" "powershell -NoProfile -ExecutionPolicy Bypass -File \"$DIR\\.remote.ps1\""
}

echo "▸ 同步源码到 $HOST:$DIR"
ssh "$HOST" "New-Item -ItemType Directory -Force -Path '$DIR' | Out-Null"
TAR="$(mktemp -t triumvir-src).tgz"
(cd "$ROOT" && COPYFILE_DISABLE=1 tar --exclude ./node_modules --exclude ./out --exclude ./dist \
  --exclude ./.git --exclude ./.win-test --exclude ./.triumvir --exclude ./docs/plans -czf "$TAR" .)
scp -q "$TAR" "$HOST:$DIR_FWD/src.tgz"
rm -f "$TAR"
remote_ps <<EOF
Set-Location '$DIR'
foreach (\$d in 'src','scripts','build') { if (Test-Path \$d) { Remove-Item -Recurse -Force \$d } }
tar -xzf src.tgz; if (\$LASTEXITCODE) { throw 'tar 解压失败' }
Remove-Item src.tgz
EOF

echo "▸ 安装依赖（package-lock 未变化时跳过）"
remote_ps <<EOF
Set-Location '$DIR'
\$hash = (Get-FileHash package-lock.json).Hash
\$stamp = 'node_modules\.lock-hash'
if ((Test-Path node_modules) -and (Test-Path \$stamp) -and ((Get-Content \$stamp) -eq \$hash)) { 'node_modules 已是最新'; exit 0 }
# 正在运行的 Electron 会锁住 node_modules\electron\dist，npm ci 前先关闭本目录的实例
Get-CimInstance Win32_Process -Filter "Name='electron.exe'" | Where-Object { \$_.CommandLine -like '*$DIR\\*' } | ForEach-Object { Stop-Process -Id \$_.ProcessId -Force }
Start-Sleep -Seconds 1
\$ErrorActionPreference = 'Continue'
npm ci --no-audit --no-fund 2>&1 | Select-Object -Last 5 | ForEach-Object { "\$_" }
if (\$LASTEXITCODE) { throw "npm ci 失败（\$LASTEXITCODE）" }
Set-Content \$stamp \$hash
EOF

echo "▸ 类型检查"
remote_ps <<EOF
Set-Location '$DIR'
\$ErrorActionPreference = 'Continue'
npm run --silent typecheck 2>&1 | ForEach-Object { "\$_" }
if (\$LASTEXITCODE) { throw '类型检查失败' }
'类型检查通过'
EOF

echo "▸ 构建"
remote_ps <<EOF
Set-Location '$DIR'
\$ErrorActionPreference = 'Continue'
\$log = npm run build 2>&1 | ForEach-Object { "\$_" }
if (\$LASTEXITCODE) { \$log | Select-Object -Last 40; throw '构建失败' }
'构建通过'
EOF

if [ "$DIST" = 1 ]; then
  echo "▸ 打包 Windows 安装包"
  # PowerShell 会把以 - 开头且含点号的参数拆开（-c.publish.x=y → -c 和 .publish.x=y），每个参数用单引号包住
  EB_EXTRA_ARGS=""
  if [ -n "$WIN_VERSION" ]; then
    EB_EXTRA_ARGS="$EB_EXTRA_ARGS '-c.extraMetadata.version=$WIN_VERSION'"
  fi
  if [ -n "$WIN_PUBLISH_URL" ]; then
    EB_EXTRA_ARGS="$EB_EXTRA_ARGS '-c.publish.provider=generic' '-c.publish.url=$WIN_PUBLISH_URL'"
  fi
  if [ -n "$WIN_CHANNEL" ]; then
    if [ "$WIN_CHANNEL" = "beta" ]; then
      EB_EXTRA_ARGS="$EB_EXTRA_ARGS '-c.publish.channel=beta'"
    fi
  fi
  remote_ps <<EOF
Set-Location '$DIR'
\$ErrorActionPreference = 'Continue'
if (Test-Path dist) { Remove-Item -Recurse -Force dist }
\$log = npx electron-builder --win $EB_EXTRA_ARGS 2>&1 | ForEach-Object { "\$_" }
if (\$LASTEXITCODE) { \$log | Select-Object -Last 40; throw '打包失败' }
Get-ChildItem dist -File | ForEach-Object { "\$(\$_.Name)  \$([math]::Round(\$_.Length/1MB,1)) MB" }
EOF
  mkdir -p "$OUT/dist"
  rm -f "$OUT/dist/"*.exe "$OUT/dist/"*.blockmap "$OUT/dist/"*.yml "$OUT/dist/"*.zip 2>/dev/null || true
  for f in $(ssh "$HOST" "Get-ChildItem '$DIR\\dist\\*' -File -Include *.exe,*.blockmap,*.yml,*.zip -Name" | tr -d '\r'); do
    scp -q "$HOST:$DIR_FWD/dist/$f" "$OUT/dist/"
  done
  echo "  安装包与更新清单已拉回 $OUT/dist/"
fi

if [ "$GUI" = 1 ]; then
  echo "▸ 在 Windows 桌面启动并截图（等待 ${WAIT}s${VIEW:+，然后切到 $VIEW 视图}）"
  SMOKE_STATUS="$(remote_ps <<EOF
\$dir = '$DIR'
@"
Get-CimInstance Win32_Process -Filter "Name='electron.exe'" | Where-Object { \`\$_.CommandLine -like '*\$dir\\*' } | ForEach-Object { Stop-Process -Id \`\$_.ProcessId -Force }
Remove-Item '\$dir\smoke.png','\$dir\smoke-window.png','\$dir\smoke-renderer.png','\$dir\smoke.txt' -ErrorAction SilentlyContinue
\`\$env:AGENT_HUB_MCP_PORT = '$PORT'
\`\$a = @('"\$dir"'); if ('$VIEW') { \`\$a = @('--remote-debugging-port=$CDP_PORT') + \`\$a }
\`\$p = Start-Process -FilePath '\$dir\node_modules\electron\dist\electron.exe' -ArgumentList \`\$a -WorkingDirectory '\$dir' -RedirectStandardError '\$dir\electron-err.log' -RedirectStandardOutput '\$dir\electron-out.log' -PassThru
Start-Sleep -Seconds $WAIT
\`\$view = 'default'
if ('$VIEW') { try { \`\$view = (& '\$dir\scripts\win-set-view.ps1' -Port $CDP_PORT -MainFile '\$dir\out\renderer\index.html' -View '$VIEW' -Screenshot '\$dir\smoke-renderer.png') -join ' ' } catch { \`\$view = "error: \`\$_" } }
# 声明 DPI 感知，否则在 125% 等缩放下只能截到屏幕左上角的一部分
Add-Type -Namespace Win32 -Name Dpi -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();'
[Win32.Dpi]::SetProcessDPIAware() | Out-Null
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
\`\$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
\`\$bmp = New-Object System.Drawing.Bitmap \`\$b.Width, \`\$b.Height
[System.Drawing.Graphics]::FromImage(\`\$bmp).CopyFromScreen(\`\$b.Location, [System.Drawing.Point]::Empty, \`\$b.Size)
\`\$bmp.Save('\$dir\smoke.png', [System.Drawing.Imaging.ImageFormat]::Png)
# --view：优先截取原生窗口；PrintWindow 返回空白时，保存主页面的合成截图。
if ('$VIEW') {
  try {
    \`\$view += ' ' + (& '\$dir\scripts\win-capture-window.ps1' -ProcessId \`\$p.Id -Out '\$dir\smoke-window.png')
  } catch {
    if (Test-Path '\$dir\smoke-renderer.png') {
      Move-Item -Force '\$dir\smoke-renderer.png' '\$dir\smoke-window.png'
      \`\$view += ' window=renderer-cdp'
    } else {
      \`\$view += " capture-error: \`\$_"
    }
  }
  Remove-Item '\$dir\smoke-renderer.png' -ErrorAction SilentlyContinue
}
\`\$titles = (Get-Process electron -ErrorAction SilentlyContinue | Where-Object MainWindowTitle | ForEach-Object MainWindowTitle) -join ' | '
"alive=\`\$(-not \`\$p.HasExited) exitCode=\`\$(\`\$p.ExitCode) windows=\`\$titles view=\`\$view" | Out-File '\$dir\smoke.txt' -Encoding utf8
"@ | Set-Content "\$dir\smoke.ps1" -Encoding UTF8
\$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
\$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \`"\$dir\smoke.ps1\`""
\$principal = New-ScheduledTaskPrincipal -UserId \$sid -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName '$TASK' -Action \$action -Principal \$principal -Force | Out-Null
# 先删除上次的结果，否则等待循环会读到旧的 smoke.txt
Remove-Item "\$dir\smoke.png","\$dir\smoke.txt" -ErrorAction SilentlyContinue
Start-ScheduledTask -TaskName '$TASK'
for (\$i = 0; \$i -lt ($WAIT + 105) -and -not (Test-Path "\$dir\smoke.txt"); \$i++) { Start-Sleep 1 }
if (-not (Test-Path "\$dir\smoke.txt")) { throw '截图超时：Windows 用户是否已登录桌面？' }
Get-Content "\$dir\smoke.txt"
EOF
  )"
  echo "$SMOKE_STATUS"
  scp -q "$HOST:$DIR_FWD/smoke.png" "$OUT/smoke.png"
  if [ -n "$VIEW" ]; then
    rm -f "$OUT/smoke-window.png"  # 只在 --view 时更新窗口截图，避免拿到旧图
    scp -q "$HOST:$DIR_FWD/smoke-window.png" "$OUT/smoke-window.png" 2>/dev/null && echo "  窗口截图（不受遮挡）：$OUT/smoke-window.png"
  fi
  scp -q "$HOST:$DIR_FWD/electron-err.log" "$OUT/electron-err.log" 2>/dev/null || true
  scp -q "$HOST:$DIR_FWD/electron-out.log" "$OUT/electron-out.log" 2>/dev/null || true
  echo "  截图：$OUT/smoke.png"
  echo "  日志：$OUT/electron-err.log、$OUT/electron-out.log"
  echo "  （应用仍在 Windows 桌面上运行，便于继续观察；下次 --gui 会先关闭它）"
  if [ -n "$VIEW" ] && { [[ "$SMOKE_STATUS" != alive=True*view=view="$VIEW"\ window=* ]] || [ ! -s "$OUT/smoke-window.png" ]; }; then
    echo "GUI 冒烟失败：未确认 $VIEW 视图与主窗口截图" >&2
    exit 1
  fi
fi

echo "✓ Windows 测试完成"

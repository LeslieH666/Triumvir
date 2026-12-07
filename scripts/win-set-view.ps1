# GUI 冒烟（scripts/test-win.sh --gui --view <view>）用：应用启动后，通过 Chrome DevTools 协议
# 预置 persisted 的 mainView 并重新加载页面，让截图停在指定视图。不改动应用代码和默认启动行为。
# view=design 时还会确保存在一个名为「GUI 冒烟」的空设计项目并设为最近打开，便于看到空画布和生成操作坞。
# 文件必须保存为带 BOM 的 UTF-8（Windows PowerShell 5.1 否则按 GBK 解析中文）。
param(
  [Parameter(Mandatory = $true)][int]$Port,
  [Parameter(Mandatory = $true)][ValidateSet('chat', 'canvas', 'design')][string]$View,
  [int]$Settle = 8
)
$ErrorActionPreference = 'Stop'

# 等待 DevTools 端口就绪，找到主窗口页面（index.html；预览 iframe 的类型是 iframe）
$page = $null
for ($i = 0; $i -lt 30 -and -not $page; $i++) {
  try {
    $page = Invoke-RestMethod "http://127.0.0.1:$Port/json/list" | Where-Object { $_.type -eq 'page' -and $_.url -match 'index\.html' } | Select-Object -First 1
  } catch { }
  if (-not $page) { Start-Sleep -Seconds 1 }
}
if (-not $page) { throw "DevTools 端口 $Port 上没有找到主窗口" }

$js = @'
(async () => {
  const view = __VIEW__;
  if (view === 'design') {
    const api = window.hub.design;
    const list = await api.list();
    let p = list.ok ? list.value.find((x) => x.name === 'GUI 冒烟') : undefined;
    if (!p) {
      const r = await api.create('GUI 冒烟');
      if (!r.ok) throw new Error(r.error.message);
      p = r.value;
    }
    localStorage.setItem('design.lastProject', JSON.stringify(p.id));
  }
  localStorage.setItem('mainView', JSON.stringify(view));
  // 稍后再刷新：直接刷新会销毁执行上下文，拿不到返回值
  setTimeout(() => location.reload(), 100);
  return 'view=' + view;
})()
'@
$js = $js.Replace('__VIEW__', (ConvertTo-Json $View))
$body = @{ id = 1; method = 'Runtime.evaluate'; params = @{ expression = $js; awaitPromise = $true; returnByValue = $true } } | ConvertTo-Json -Depth 5 -Compress

$ct = [Threading.CancellationToken]::None
$ws = New-Object System.Net.WebSockets.ClientWebSocket
try {
  $ws.ConnectAsync([Uri]$page.webSocketDebuggerUrl, $ct).Wait()
  $bytes = [Text.Encoding]::UTF8.GetBytes($body)
  $ws.SendAsync((New-Object 'System.ArraySegment[byte]' -ArgumentList @(, $bytes)), [System.Net.WebSockets.WebSocketMessageType]::Text, $true, $ct).Wait()
  $buf = New-Object byte[] 65536
  $recv = $ws.ReceiveAsync((New-Object 'System.ArraySegment[byte]' -ArgumentList @(, $buf)), $ct)
  if (-not $recv.Wait(20000)) { throw 'DevTools 无响应' }
  $reply = [Text.Encoding]::UTF8.GetString($buf, 0, $recv.Result.Count)
} finally {
  $ws.Dispose()
}
if ($reply -match '"exceptionDetails"') { throw "预置视图失败：$reply" }
Start-Sleep -Seconds $Settle
"view=$View"

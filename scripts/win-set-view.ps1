# GUI 冒烟：通过 DevTools 预置主窗口的工作视图，待重新加载并渲染后再截图。
# 文件必须保存为带 BOM 的 UTF-8（Windows PowerShell 5.1 否则按 GBK 解析中文）。
param(
  [Parameter(Mandatory = $true)][int]$Port,
  [Parameter(Mandatory = $true)][string]$MainFile,
  [Parameter(Mandatory = $true)][ValidateSet('chat', 'canvas', 'design')][string]$View,
  [Parameter(Mandatory = $true)][string]$Screenshot
)
$ErrorActionPreference = 'Stop'
$mainPath = [IO.Path]::GetFullPath($MainFile)
$mainUrl = ConvertTo-Json ([Uri]$mainPath).AbsoluteUri -Compress
$viewJson = ConvertTo-Json $View -Compress
$deadline = [DateTime]::UtcNow.AddSeconds(55)
$requestId = 0

function Send-Cdp($ws, [string]$method, $params = @{}) {
  $id = ++$script:requestId
  $body = @{ id = $id; method = $method; params = $params } | ConvertTo-Json -Depth 5 -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($body)
  $timeout = [Threading.CancellationTokenSource]::new([TimeSpan]::FromSeconds(5))
  $message = [IO.MemoryStream]::new()
  try {
    $ws.SendAsync([ArraySegment[byte]]::new($bytes), 'Text', $true, $timeout.Token).GetAwaiter().GetResult() | Out-Null
    $buffer = [ArraySegment[byte]]::new([byte[]]::new(16384))
    do {
      $message.SetLength(0)
      do {
        $frame = $ws.ReceiveAsync($buffer, $timeout.Token).GetAwaiter().GetResult()
        if ($frame.MessageType -eq 'Close') { throw 'DevTools 连接已关闭' }
        $message.Write($buffer.Array, 0, $frame.Count)
      } until ($frame.EndOfMessage)
      $reply = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString($message.ToArray()))
    } until ($reply.id -eq $id)
    if ($reply.error) { throw "DevTools ${method}：$($reply.error.message)" }
    if ($reply.result.exceptionDetails) {
      $exception = $reply.result.exceptionDetails
      $detail = $exception.exception.description
      if (-not $detail) { $detail = $exception.text }
      throw "DevTools ${method}：$detail"
    }
    return $reply.result
  } finally {
    $message.Dispose()
    $timeout.Dispose()
  }
}

function Evaluate($ws, [string]$expression) {
  $reply = Send-Cdp $ws 'Runtime.evaluate' @{ expression = $expression; awaitPromise = $true; returnByValue = $true }
  return $reply.result.value
}

# target 的 url 可能是待提交的导航地址。写入前还要检查实际执行上下文和 React 根节点。
$ready = @"
window === window.top && location.protocol === 'file:' &&
  decodeURI(location.href).toLowerCase() === decodeURI($mainUrl).toLowerCase() &&
  document.readyState === 'complete' && window.hub && document.querySelector('#root')?.childElementCount > 0
"@
$ready = $ready.Trim()

$lastStatus = 'DevTools 尚未就绪'
$ws = $null
try {
  while ([DateTime]::UtcNow -lt $deadline) {
    $next = $null
    try {
      $targets = Invoke-RestMethod "http://127.0.0.1:$Port/json/list" -TimeoutSec 2
      $pages = @($targets | Where-Object {
        if ($_.type -ne 'page' -or -not $_.webSocketDebuggerUrl) { return $false }
        $uri = $null
        [Uri]::TryCreate($_.url, [UriKind]::Absolute, [ref]$uri) -and $uri.IsFile -and $uri.LocalPath -ieq $mainPath
      })
      if ($pages.Count -eq 1) {
        $next = [System.Net.WebSockets.ClientWebSocket]::new()
        $connect = [Threading.CancellationTokenSource]::new([TimeSpan]::FromSeconds(2))
        try {
          $next.ConnectAsync([Uri]$pages[0].webSocketDebuggerUrl, $connect.Token).GetAwaiter().GetResult() | Out-Null
        } finally { $connect.Dispose() }
        $state = Evaluate $next "({ ready: Boolean($ready), url: location.href, bodyLength: document.body?.innerHTML.length ?? 0 })"
        if ($state.ready) {
          $ws = $next
          $next = $null
          break
        }
        $lastStatus = "主文档 $($state.url)，body 长度 $($state.bodyLength)"
      } else {
        $lastStatus = "主窗口匹配数 $($pages.Count)，targets：$((@($targets) | ForEach-Object { $_.type + ' ' + $_.url }) -join ', ')"
      }
    } catch {
      $lastStatus = $_.Exception.Message
    } finally {
      if ($next) { $next.Dispose() }
    }
    Start-Sleep -Milliseconds 500
  }
  if (-not $ws) { throw "DevTools 端口 $Port 的主窗口未就绪：$lastStatus" }

  $project = Evaluate $ws @"
(async () => {
  if (!($ready)) throw new Error('主文档尚未就绪');
  const view = $viewJson;
  let projectName = null;
  if (view === 'design') {
    const api = window.hub.design;
    const list = await api.list();
    if (!list.ok) throw new Error(list.error.message);
    let project = list.value.find((item) => item.name === 'GUI 冒烟');
    if (!project) {
      const result = await api.create('GUI 冒烟');
      if (!result.ok) throw new Error(result.error.message);
      project = result.value;
    }
    localStorage.setItem('design.lastProject', JSON.stringify(project.id));
    projectName = project.name;
  }
  localStorage.setItem('mainView', JSON.stringify(view));
  return projectName;
})()
"@

  # 确认下一次检查的是重新加载之后的文档，即使原先已在所请求的视图。
  $navigationStart = Evaluate $ws 'performance.timeOrigin'
  Send-Cdp $ws 'Page.reload' | Out-Null
  $deadline = [DateTime]::UtcNow.AddSeconds(20)
  $projectJson = 'null'
  if ($project) { $projectJson = ConvertTo-Json $project -Compress }
  $visible = @"
(() => {
  if (!($ready) || performance.timeOrigin === $navigationStart) return false;
  const selector = { chat: 'main.chat-main', canvas: 'main.canvas', design: 'main.design-main' }[$viewJson];
  const view = document.querySelector(selector + ':not([data-view-hidden])');
  return Boolean(view && view.getClientRects().length && (!$projectJson || view.innerText.includes($projectJson)));
})()
"@
  $lastStatus = '等待新文档渲染'
  while ([DateTime]::UtcNow -lt $deadline) {
    try {
      if (Evaluate $ws $visible) {
        # 等待 Chromium 提交合成帧。原生窗口截图失败时，用同一主页面的合成截图。
        Start-Sleep -Milliseconds 750
        $capture = Send-Cdp $ws 'Page.captureScreenshot' @{ format = 'png'; fromSurface = $true }
        [IO.File]::WriteAllBytes($Screenshot, [Convert]::FromBase64String($capture.data))
        return "view=$View"
      }
    } catch {
      $lastStatus = $_.Exception.Message
    }
    Start-Sleep -Milliseconds 500
  }
  throw "刷新后 $View 视图未显示：$lastStatus"
} finally {
  if ($ws) { $ws.Dispose() }
}

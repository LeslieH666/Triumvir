# GUI 冒烟（scripts/test-win.sh --gui --view <view>）用：截取指定进程的主窗口本身。
# 用 PrintWindow（PW_RENDERFULLCONTENT），窗口被其他程序遮挡时也能截到，包含 titleBarOverlay 绘制的系统窗口按钮。
# 文件必须保存为带 BOM 的 UTF-8（Windows PowerShell 5.1 否则按 GBK 解析中文）。
param(
  [Parameter(Mandatory = $true)][int]$ProcessId,
  [Parameter(Mandatory = $true)][string]$Out
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class TriumvirWinCap {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
}
'@
[TriumvirWinCap]::SetProcessDPIAware() | Out-Null
$proc = Get-Process -Id $ProcessId
$proc.Refresh()
$h = $proc.MainWindowHandle
if ($h -eq [IntPtr]::Zero) { throw "进程 $ProcessId 没有主窗口" }
$r = New-Object TriumvirWinCap+RECT
[TriumvirWinCap]::GetWindowRect($h, [ref]$r) | Out-Null
$w = $r.Right - $r.Left; $ht = $r.Bottom - $r.Top
if ($w -le 0 -or $ht -le 0) { throw '窗口尺寸无效（是否被最小化？）' }
$bmp = New-Object System.Drawing.Bitmap $w, $ht
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
try { [TriumvirWinCap]::PrintWindow($h, $hdc, 2) | Out-Null } finally { $g.ReleaseHdc($hdc); $g.Dispose() }
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
"window=${w}x${ht}"

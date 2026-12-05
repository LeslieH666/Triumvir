# Triumvir 开发约定

Electron + React 多 Agent 协同平台。**一套代码同时支持 macOS（arm64）和 Windows 11（x64）**，不按平台拆分目录或分支。

## 常用命令
- `npm run dev`：本地开发（macOS）
- `npm run typecheck` / `npm run build`：类型检查 / 构建
- `npm run dist`：macOS 打包、签名并安装到 /Applications
- `npm run test:win -- [--gui] [--dist]`：在局域网 Windows 测试机上远程同步、构建；`--gui` 把应用启动到 Windows 桌面并截图到 `.win-test/<目录>/smoke.png`；`--dist` 打 Windows 安装包并拉回本机

## 跨平台规则
- **只在 Mac 上改代码**。Windows 上的 `D:\triumvir` 只是构建副本，每次由 `test:win` 覆盖，不要在那边改。
- 改动涉及主进程、文件路径、子进程调用、窗口外观或打包配置时，**必须跑 `npm run test:win -- --gui` 并查看截图**；纯界面的小改动可以攒几次再跑。macOS 也要保证 `typecheck` 和 `build` 通过。
- 平台差异按功能就近处理，不按平台拆目录：
  - 少量分支：在原文件里判断 `process.platform`
  - 分支多了：拆成同目录的 `xxx.darwin.ts` / `xxx.win32.ts`，由一个入口文件选用
  - 样式：用 `[data-platform="win32"]` / `[data-platform="darwin"]`（renderer 启动时设置在 `<html>` 上，取值来自 `window.hub.platform`）
  - 打包：`package.json` 的 `build.mac` / `build.win`
- 路径一律用 `path.join` / `path.resolve`，不要手写 `/` 拼接；renderer 里显示文件名用 `src/renderer/src/platform.ts` 的 `baseName`（同时支持 `/` 和 `\`）。
- 子进程：Windows 上可执行文件带 `.exe`；Node 不能在没有 shell 的情况下直接运行 `.bat`/`.cmd`，应该找到它最终调用的 exe 直接运行；加上 `windowsHide: true`；Windows 命令行总长度上限约 32K 字符，长文本走文件或 stdin。
- 第三方应用的安装位置：macOS 在 `/Applications/*.app`；Windows 依次查 `%LOCALAPPDATA%\Programs`、`%ProgramFiles%`、`%ProgramFiles(x86)%`。
- 窗口：macOS 用 `hiddenInset` 加红绿灯；Windows 用 `titleBarOverlay`（高 52px，颜色与 `--bg-side` 一致），工具栏右侧要给系统窗口按钮留出空间。

## Windows 测试机
- SSH 别名 `win`（见 `~/.ssh/config`），默认 shell 是 Windows PowerShell 5.1；生成的 `.ps1` 文件要带 UTF-8 BOM，否则中文会乱码并破坏语法。
- C 盘空间紧张，测试目录和缓存都放在 D 盘（`D:\triumvir`、`D:\triumvir-cache`）。多人并行测试时用 `WIN_DIR='D:\triumvir-xx'` 各用一个目录。
- `--gui` 要求 Windows 用户保持登录在桌面（可以锁屏）。

# CCPM —— Claude Code 管理器

浏览与管理本机 Claude Code 会话的 Windows 桌面工具（Tauri 2 + Rust + 原生 HTML/JS）。

## 界面预览

![管理器](screenshots/main-window.jpg)

![会话详情](screenshots/session-detail.jpg)

![Agent 观测](screenshots/observer.jpg)

![Agent 观测运行中](screenshots/observer-running.jpg)

## 功能

- 首页按项目分组列出全部 Claude Code 会话，显示项目最初会话日期与最近活动时间
- 会话详情：消息记录、工具调用状态、Git 分支 / 未提交 / 最近提交 / 远程地址
- Token 统计：输入、输出、缓存读 / 写与命中缓存率
- 恢复会话、启动新会话：在 Windows Terminal 中按所选权限模式运行
- 会话右键菜单：恢复、详情弹窗、观测面板、复制 ID、打开项目文件夹、删除（应用内确认）
- Agent 观测窗口：单独窗口实时查看会话运行状态、工具调用、任务计划与子代理；工具完成与任务结束时播放提示音（右上角可开关）
- 磁盘缓存 + 增量重扫，启动秒开
- 搜索、自定义右键菜单、鼠标侧键 / Esc 返回

## 运行环境

- Windows 10 / 11（WebView2）
- 已安装 Claude Code CLI（`claude` 命令在 PATH 中）

## 开发

```bash
npm install
npm run dev
```

Tauri 调试：

```bash
tauri dev
```

## 构建

```bash
tauri build
```

产物位于 `src-tauri/target/release/bundle/nsis/`。

便携版（单文件免安装）：

```bash
tauri build --no-bundle
```

产物为 `src-tauri/target/release/ccm.exe`。

## 关于

- 缩写：CCPM
- 版本：1.0.73
- 开发者：明灯花月夜
- 开源地址：https://github.com/mdhyy008/CCPM

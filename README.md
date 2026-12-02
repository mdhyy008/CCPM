# CCPM —— Claude Code 项目管理器

浏览与管理本机 Claude Code 会话的 Windows 桌面工具（Tauri 2 + Rust + 原生 HTML/JS）。

## 功能

- 首页按项目分组列出全部 Claude Code 会话，显示项目最初会话日期与最近活动时间
- 会话详情：消息记录、工具调用状态、Git 分支 / 未提交 / 最近提交 / 远程地址
- Token 统计：输入、输出、缓存读 / 写与命中缓存率
- 恢复会话、启动新会话：在 Windows Terminal 中按所选权限模式运行
- 会话右键菜单：恢复、详情弹窗、复制 ID、打开项目文件夹、删除（应用内确认）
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

## 关于

- 缩写：CCPM
- 版本：1.0.23
- 开发者：明灯花月夜
- 网址：https://mdhyy.cn

# Orca Live2D Pet

**[简体中文](#简体中文) · [English](#english)**

**给你的 Orca AI，一个鲜活的桌面伙伴 · A lively transparent Live2D desktop companion for Orca (Windows 10/11).**

[![Live2D Pet Demo: thinking, working, waiting, done, and touch interactions](https://raw.githubusercontent.com/MurasameCyan/ccgui-plugin-live2d-pets/main/docs/media/hero.gif)](https://raw.githubusercontent.com/MurasameCyan/ccgui-plugin-live2d-pets/main/docs/media/hero.mp4)

[Watch HD MP4 Demo / 观看高清 MP4 演示](https://raw.githubusercontent.com/MurasameCyan/ccgui-plugin-live2d-pets/main/docs/media/hero.mp4) · 24s loop · silent

> Preview artwork & demo come from upstream [MurasameCyan/ccgui-plugin-live2d-pets](https://github.com/MurasameCyan/ccgui-plugin-live2d-pets) (`ds-h-v3`). This repository and its releases **do not bundle any third-party binary model files**—official Live2D sample models load directly from CDN, and community packs download on demand from upstream releases.

---

<a id="简体中文"></a>
## 简体中文

本项目基于开源项目 [MurasameCyan/ccgui-plugin-live2d-pets](https://github.com/MurasameCyan/ccgui-plugin-live2d-pets)（Fork 参考：[HorizonZoot/ccgui-plugin-live2d-pets](https://github.com/HorizonZoot/ccgui-plugin-live2d-pets)）适配开发，专为 [Orca](https://github.com/stablyai/orca) 打造的无边框透明悬浮 Live2D 桌面伙伴插件（Windows 10/11）。

### 一、安装与首次启用（必读）

> **为什么第一次安装后，还需要点击下载一个约 1 MB 的执行文件？**
> 1. **商店规范与架构原因**：Orca 仅提供侧边栏/标签页沙盒视图，无法直接在主窗口外绘制透明穿透的桌面悬浮层；同时 Orca 社区插件商店**禁止仓库内提交 `.exe` 二进制文件**。因此本插件将透明悬浮窗外壳 `orca-live2d-pet-shell.exe`（Rust + WebView2，源码完全公开在 [`shell/`](shell/)）独立托管在 GitHub Release。
> 2. **零静默下载，完全由你触发**：安装插件后**不会自动弹出桌宠，也不会在后台静默下载任何程序**，必须由你主动点击一次状态栏入口后才会拉取。
> 3. **防篡改校验**：下载全程强制 `https://`，并严格对照源码中硬编码的 **ZIP + EXE 双重 SHA-256** 校验，校验不通过会直接中止。

#### 3 步快速上手
1. **安装插件**
   - 在 Orca 中打开 **Settings → Plugins**，从社区目录搜索 **Live2D Pet** 点击 **Install**（或运行 `orca plugin install HorizonZoot/orca-live2d-pet`），按提示确认只读状态与配置权限（`agent:read`、`workspace:read`、`settings:own`）。
2. **首次一键下载并启动悬浮窗外壳（仅首次需要）**
   - 启用插件后，点击 **Orca 窗口底部状态栏** 的 **`Live2D: 点击一键安装悬浮窗`**（或在命令面板执行 `Live2D Pet: Download / Repair Overlay Shell`）。
   - 插件会自动下载约 `1 MB` 的 `orca-live2d-pet-shell.exe`、完成 SHA-256 校验并解压至 `%APPDATA%\orca\plugin-data\live2d-pet\bin\`，随后**立即在工作区角落弹出桌宠**（默认经 CDN 直载 Live2D 官方示例 `Hiyori`，免下载模型立即可用）。
   - *国内网络提示*：若直连 GitHub Release 较慢，请先在 **Settings → Plugins → Live2D Pet** 中填写「GitHub HTTPS 下载镜像前缀（可选）」（例如 `https://ghfast.top/`），再点击状态栏安装；即使走镜像，依然强制校验源码内固定的 SHA-256。
3. **自由换模型与性格人设**
   - 打开 **Settings → Plugins → Live2D Pet**：
     - **模型选择**：可直接切换 5 款 Live2D 官方示例（零下载），或选中 `大肥鱼 ds-h-v3` / `GPT` / `Gemini` / `Claude` 自动从上游 Release 下载、校验并热切换，也支持 `custom` 填本地 `.model3.json` 或 `https://` URL。
     - **台词人设**：支持 6 套人设（温柔治愈 / 傲娇 / 元气 / 天然呆 / 三无 / 病娇），修改后实时生效。

### 二、日常使用与交互操作

| 操作 | 效果 |
| --- | --- |
| **左键点触角色**（头 / 手 / 腿 / 身体） | 触发不同部位动作反馈与人设台词气泡 |
| **按住角色拖拽** | 拖动到工作区任意位置，自动记忆最近的左/右边缘锚点，缩放窗口不漂移 |
| **鼠标悬停角色 + `Ctrl + 滚轮`** | 无级缩放角色大小（空白透明处滚轮直接穿透给底层 Orca，不误触） |
| **右键点击角色** | 打开极简菜单：选择 **「跟随工作区」** 或 **「锁定会话 ›」** 单独盯住某个指定会话；也可重置缩放或隐藏桌宠 |
| **点击底部状态栏 `Live2D`** | 在 **智能穿透（推荐）→ 常驻可点 → 隐藏** 之间快速循环切换 |
| **自动隐身与截图保护** | 切进 Orca「设置 / 插件中心 / 技能 / 自动化」等非工作区页面或切出 Orca 时自动隐藏并停用渲染（后台零 GPU 占用）；在工作区按 `Win+Shift+S` 等截图时保持可见 |

### 三、模型库（零体积直载 + 一键下载部署）

1. **内置 Live2D 官方示例（经 jsDelivr CDN 直载，免下载）**：`hiyori`、`haru`、`mao`、`mark`、`natori`（遵循 [Live2D 示例模型条款](https://www.live2d.com/eula/live2d-sample-model-terms_cn.html)）。
2. **可选社区模型（设置页选中自动拉取、SHA-256 校验并解压至 `%APPDATA%\orca\plugin-data\live2d-pet\models\`）**：

| 模型 | 预览（来自原项目） | 说明 |
| --- | --- | --- |
| **大肥鱼 `ds-h-v3`** | 同顶部动态演示 | 支持思考转 `Working` 唱歌循环与同步歌词、四部位互动 |
| **GPT · 白发龙角与云朵** (`gpt-little`) | [![GPT Preview](https://raw.githubusercontent.com/MurasameCyan/ccgui-plugin-live2d-pets/model-gpt-little-20261130/previews/gpt-little.png)](https://raw.githubusercontent.com/MurasameCyan/ccgui-plugin-live2d-pets/model-gpt-little-20261130/previews/gpt-little.png) | 147 个分块网格，解压后约 30.9 MB |
| **Gemini · 紫发猫耳与星星** (`gemini-little`) | [![Gemini Preview](https://raw.githubusercontent.com/MurasameCyan/ccgui-plugin-live2d-pets/model-gemini-little-20261130/previews/gemini-little.png)](https://raw.githubusercontent.com/MurasameCyan/ccgui-plugin-live2d-pets/model-gemini-little-20261130/previews/gemini-little.png) | 137 个分块网格，解压后约 24.9 MB |
| **Claude · 橙发读书** (`claude-little`) | [![Claude Preview](https://raw.githubusercontent.com/MurasameCyan/ccgui-plugin-live2d-pets/model-claude-little-20261130/previews/claude-little.png)](https://raw.githubusercontent.com/MurasameCyan/ccgui-plugin-live2d-pets/model-claude-little-20261130/previews/claude-little.png) | 眼部差分与翻书姿态，解压后约 11.8 MB |

3. **自定义模型**：在设置页将「模型选择」设为 `custom`，填入本地 `.model3.json` 文件路径、模型目录路径或 `https://` 远程地址。

### 四、本地开发构建
```powershell
# 1. 编译原生 Win32 + WebView2 透明悬浮窗外壳 (~1 MB)
cd shell; cargo build --release; cd ..

# 2. 校验插件清单并作为开发插件加载
orca plugin validate .
orca plugin dev load .
```

### 五、安全校验、本地访问与卸载清理
1. **HTTPS 强制传输 + 源码硬编码 SHA-256（Fail-Closed）**：外壳固定指向 `HorizonZoot/orca-live2d-pet@v0.1.1`，源码中硬编码校验 ZIP 与 `orca-live2d-pet-shell.exe` 双重 SHA-256；4 款可选社区模型包同样硬编码 SHA-256，校验失败立即中止。所有 ZIP 解压前均解析 Central Directory 拦截路径穿越（`..`）、绝对路径、盘符与符号链接，解压后再次递归检查无符号链接。
2. **Orca 内部视图状态只读访问（本地）**：原生外壳仅在本机以只读方式轮询 `%APPDATA%\orca\orca-profile-index.json` 与 `profiles/<id>/active-view.json`，用于在切进设置/插件中心等非工作区页面时自动隐藏悬浮窗；不修改任何内部文件、不外传任何数据，未来若 Host API 暴露顶层视图焦点将直接迁移。
3. **Windows 低级鼠标钩子（`WH_MOUSE_LL`）**：仅在桌宠可见期间挂接（[`shell/src/mouse_hook.rs`](shell/src/mouse_hook.rs)），用于在不抢夺 Orca 窗口焦点的前提下实现 `Ctrl + 滚轮` 缩放与点击窗外关闭右键菜单；不记录、不持久化、不外传任何键鼠输入，退出时投递 `WM_QUIT` 立即卸载。
4. **数据存储与彻底卸载清理**：下载的外壳、可选模型与偏好配置全部独立存放在 `%APPDATA%\orca\plugin-data\live2d-pet\`。卸载插件后如需彻底清理该目录，在 PowerShell 中执行：
   ```powershell
   Remove-Item -Recurse -Force "$env:APPDATA\orca\plugin-data\live2d-pet"
   ```

---

<a id="english"></a>
## English

Adapted from [MurasameCyan/ccgui-plugin-live2d-pets](https://github.com/MurasameCyan/ccgui-plugin-live2d-pets) (fork reference: [HorizonZoot/ccgui-plugin-live2d-pets](https://github.com/HorizonZoot/ccgui-plugin-live2d-pets)), **Orca Live2D Pet** brings a borderless, transparent, click-through Live2D desktop companion to [Orca](https://github.com/stablyai/orca) on Windows 10/11.

It mirrors your active workspace or a pinned session's AI agent state (`thinking`, `waiting`, `error`, `done`, `idle`), supports proximity gaze tracking, multi-zone touch interactions, `Ctrl + Wheel` resizing, edge-anchored dragging, 6 dialogue personas, and one-click model switching/downloading in Settings.

### 1. Installation & First-Time Setup (Read First)

> **Why is there a one-time ~1 MB executable download on first launch?**
> 1. **Platform & directory policy**: Orca plugins run inside sidebar panels/tabs and cannot render a transparent click-through overlay outside Orca's panes natively, and the Orca Community Plugin Directory **prohibits committing `.exe` binaries in plugin repositories**. Therefore, the tiny Win32 + WebView2 transparent overlay shell (`orca-live2d-pet-shell.exe`, ~1 MB, full Rust source under [`shell/`](shell/)) is hosted separately as a GitHub Release asset.
> 2. **User-initiated only (never silent)**: Installing the plugin **does not auto-download anything on startup**. Nothing is fetched until you click the status bar item or run the setup command yourself.
> 3. **Pinned integrity verification**: All downloads require `https://` (including every redirect and optional mirror) and verify **both the ZIP archive and the extracted `orca-live2d-pet-shell.exe`** fail-closed against SHA-256 digests hardcoded in [`src/bootstrap-manager.ts`](src/bootstrap-manager.ts).

#### Quick Start (3 Steps)
1. **Install the plugin**
   - Open **Settings → Plugins** in Orca, search **Live2D Pet** in the community marketplace and click **Install** (or run `orca plugin install HorizonZoot/orca-live2d-pet`), then approve its read-only & settings capabilities (`agent:read`, `workspace:read`, `settings:own`).
2. **One-click overlay shell setup (first time only)**
   - Click **`Live2D: 点击一键安装悬浮窗`** in Orca's **bottom status bar** (or run `Live2D Pet: Download / Repair Overlay Shell` from the Command Palette).
   - The plugin downloads `orca-live2d-pet-shell.exe` (~1 MB) over HTTPS, verifies its pinned SHA-256 digests, extracts it into `%APPDATA%\orca\plugin-data\live2d-pet\bin\`, and **immediately launches the companion** using the built-in Live2D official sample `Hiyori` (loaded from jsDelivr CDN, no model download needed).
   - *Optional mirror*: If GitHub Releases are slow in your region, set an `https://` prefix in **Settings → Plugins → Live2D Pet → GitHub HTTPS Download Mirror** before clicking install. Pinned SHA-256 verification is still strictly enforced.
3. **Customize models & personas**
   - Open **Settings → Plugins → Live2D Pet** to switch between 5 built-in Live2D CDN samples, auto-download any of the 4 upstream community packs (`ds-h-v3`, `gpt-little`, `gemini-little`, `claude-little`), point `custom` to your own `.model3.json` / folder / `https://` URL, or switch among 6 dialogue personas and FPS caps (`30` / `60`).

### 2. Everyday Controls & Interactions

| Action | Behavior |
| --- | --- |
| **Left-click character** (head / hand / leg / body) | Plays region-specific motion reactions and persona dialogue |
| **Drag character** | Reposition anywhere in the workspace; auto-anchors to nearest left/right edge so window resizes never cause drift |
| **Hover character + `Ctrl + Wheel`** | Smooth zoom in/out (scrolling over transparent background passes straight through to Orca) |
| **Right-click character** | Minimal menu: **Follow Workspace** or **Pin Session ›** to track one specific session, reset zoom, or hide the overlay |
| **Click `Live2D` in bottom status bar** | Cycles **Smart Click-Through (default) → Always Interactive → Hidden** |
| **Auto-hide & screenshot friendly** | Auto-hides and pauses Live2D rendering (0% background GPU) when switching to Orca Settings/Plugins/Skills/Automations or another app; stays visible during `Win+Shift+S` screen captures |

### 3. Models
- **Built-in Live2D Official Samples (CDN, zero download)**: `hiyori`, `haru`, `mao`, `mark`, `natori` (governed by [Live2D Sample Model Terms](https://www.live2d.com/eula/live2d-sample-model-terms_en.html)).
- **On-Demand Community Packs (auto-downloaded & SHA-256 verified from upstream releases into `%APPDATA%\orca\plugin-data\live2d-pet\models\`)**: `ds-h-v3` (with `Working` singing loop & synced lyrics), `gpt-little` (~30.9 MB), `gemini-little` (~24.9 MB), `claude-little` (~11.8 MB).
- **Custom Model**: Choose `custom` and specify a local `.model3.json` file, model directory, or `https://` URL.

### 4. Local Development
```powershell
# 1. Build the native Win32 + WebView2 overlay shell (~1 MB)
cd shell; cargo build --release; cd ..

# 2. Validate and load as a dev plugin
orca plugin validate .
orca plugin dev load .
```

### 5. Security, Local Access & Uninstall Disclosures
1. **HTTPS-Only + Pinned Source SHA-256 (Fail-Closed)**: The overlay shell is pinned to immutable tag `HorizonZoot/orca-live2d-pet@v0.1.1` with both archive and `.exe` SHA-256 digests hardcoded in [`src/bootstrap-manager.ts`](src/bootstrap-manager.ts). All 4 optional community model packs also enforce hardcoded SHA-256 digests fail-closed. Every ZIP archive is pre-scanned via its Central Directory before invoking `tar.exe` (rejecting `..` traversal, absolute paths, drive letters/colons, ZIP64, and Unix symlinks) and checked symlink-free after extraction.
2. **Read-Only Local Orca View State Access**: The Windows shell locally reads `%APPDATA%\orca\orca-profile-index.json` and `profiles/<id>/active-view.json` (read-only, mtime-cached) solely to detect whether Orca is on the workspace view (`activeView === "terminal"`) so the overlay auto-hides on Settings/Plugins/Skills pages. Nothing is modified or transmitted; this can migrate to an official Host API once exposed.
3. **Windows Low-Level Mouse Hook (`WH_MOUSE_LL`)**: Installed only while the overlay is visible ([`shell/src/mouse_hook.rs`](shell/src/mouse_hook.rs)) to support non-activating `Ctrl + Wheel` zooming over the character and outside-click dismissal of the context menu. No input events are logged, stored, or transmitted; the hook thread exits cleanly via `WM_QUIT` on shutdown.
4. **External Data Folder & Full Cleanup on Uninstall**: Downloaded binaries, optional models, and UI/pin preferences live outside the plugin install folder at `%APPDATA%\orca\plugin-data\live2d-pet\`. To remove all downloaded data after uninstalling the plugin:
   ```powershell
   Remove-Item -Recurse -Force "$env:APPDATA\orca\plugin-data\live2d-pet"
   ```

---

## Repository Layout · 目录结构

- `orca-plugin.json`: Orca Manifest v2 plugin definition (with `icon` & `cover` preview fields)
- `assets/`: Static raster preview images (`icon.png` `256×256`, `cover.jpg` `1600×1000`)
- `src/`: TypeScript `trusted-worker` controller, workspace/session registries, and pinned HTTPS bootstrap manager
- `web/`: WebView2 Live2D stage, Cubism 5.3 R5 web runtime, proximity gaze bridge, motion director, and minimal menu
- `shell/`: Rust (`tao` + `wry` + `windows-rs`) transparent always-on-top overlay shell source
- `.github/workflows/release-runtime.yml`: Builds and publishes the shell-only archive + `.sha256` on explicit `shell-v*` tags

## Credits & Licenses · 致谢与开源许可

- **Upstream**: Dialogue personas, Cubism 5.3 Web rendering integration, model catalog, and preview media originate from [MurasameCyan/ccgui-plugin-live2d-pets](https://github.com/MurasameCyan/ccgui-plugin-live2d-pets).
- **Plugin & Shell Source**: [MIT License](LICENSE).
- **Third-Party Runtimes & Models**: See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and `web/vendor/*.LICENSE*` for Live2D Cubism Core/Framework, PixiJS, and model asset licensing terms.

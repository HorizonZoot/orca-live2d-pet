# Orca Live2D Pet

为 [Orca](https://github.com/stablyai/orca) 打造的无边框透明悬浮 Live2D 桌面伙伴插件（Windows 10/11）。

实时同步当前工作区或指定会话的 AI Agent 状态（`idle` / `thinking` / `waiting` / `done` / `error`），支持像素级智能鼠标穿透、视线与头部跟随、部位点触互动（摸头/摸手/摸腿/点身体）、`Ctrl + 滚轮` 缩放、6 套性格台词人设，以及思考唱歌循环与歌词同步。

---

## 核心特性

- **工作区聚合 + 单会话精确锁定**：默认跟随当前聚焦工作区，也可右键角色展开二级菜单锁定到任意具体会话（如某个 `pi` / `claude` / `antigravity` 会话）。
- **像素级智能穿透（Smart Click-Through）**：基于 WebGL 帧缓冲 Alpha 探测，透明区域 100% 穿透给底部 Orca 编辑器/终端，光标停在角色实体上时自动接管点触与拖拽。
- **工作区专属显隐 & 截图防消失**：切进 Orca「设置 / 插件中心 / 技能 / 自动化」等非工作区页面时自动隐藏并归零 GPU 渲染；`Win+Shift+S` 等截图遮罩唤起时保持角色可见。
- **一键运行包自举（无仓库二进制）**：插件仓库仅包含纯文本可审计源码（符合 Orca Community Plugins 规范）。首次点击底部状态栏 `Live2D: 点击一键安装运行包` 即可自动下载同版本 GitHub Release 运行包、强制校验 SHA-256 并解压至 `%APPDATA%\orca\plugin-data\live2d-pet\`。
- **自定义模型导入**：在 Orca「设置 → 插件 → Live2D Pet」中填入任意本地 `.model3.json` 路径、模型文件夹或远程 `https://` 模型地址即可热切换。

---

## 安装与首次启用

### 从 Orca 社区商店安装
1. 打开 Orca **Settings → Plugins → Add marketplace**，添加社区目录：
   - URL: `https://github.com/stablyai/orca-community-plugins.git`
   - Ref: `main`
2. 搜索 **Live2D Pet** 并点击 **Install**，审批插件所需的只读状态与配置权限（`agent:read`、`workspace:read`、`settings:own`）。
3. 点击 Orca 底部状态栏的 **`Live2D: 点击一键安装运行包`**（或在命令面板执行 `Live2D Pet: Download / Repair Runtime Bundle`），等待数秒自动拉取并校验运行包后即可出现桌宠。

> 若国内网络访问 GitHub Release 较慢，可在 **Settings → Plugins → Live2D Pet** 中填写「GitHub 下载镜像前缀」后再点重试。

---

## 本地开发与构建

```powershell
# 1. 编译原生 Win32 + WebView2 透明悬浮窗外壳 (约 1.04 MB)
cd shell
cargo build --release
cd ..

# 2. 校验插件清单与目录规范
orca plugin validate .

# 3. 作为本地开发插件加载进 Orca
orca plugin dev load .
```

当 `shell/target/release/orca-live2d-pet-shell.exe` 与 `web/models/ds-h-v3/` 存在时，插件会自动优先使用本地构建产物，无需联网下载。

---

## 目录结构

- `orca-plugin.json`：Orca Manifest v2 插件清单（位于仓库根目录）
- `src/`：TypeScript `trusted-worker` 插件控制器、工作区/会话注册表与一键自举模块
- `web/`：WebView2 前端舞台、Cubism 5.3 R5 Web 运行时、动作编导与极简右键菜单
- `shell/`：Rust (`tao` + `wry` + `windows-rs`) 透明置顶悬浮窗外壳源码
- `.github/workflows/release-runtime.yml`：推送 `v*` Tag 时自动编译打包 `live2d-pet-runtime-win-x64.zip` 与 `.sha256` 到 GitHub Releases

---

## 开源许可与第三方声明

- 本仓库插件与外壳源码采用 [MIT License](LICENSE)。
- `web/vendor/` 下的第三方运行时保留各自原始许可与版权通告（详见 `web/vendor/*.LICENSE*`）：
  - Live2D Cubism Core：Live2D Proprietary Software License（Redistributable Code）
  - Live2D Cubism Framework：Live2D Open Software License
  - PixiJS 6.5.10 / `@pixi/unsafe-eval` / `pixi-live2d-display`：MIT License
- 通过 GitHub Releases 单独分发的模型包或用户自行导入的模型资产受各模型权利人条款约束，不自动适用本仓库源码的 MIT 许可。

# Orca Live2D Pet

**给你的 Orca AI，一个鲜活的桌面伙伴。**

本项目基于开源项目 [MurasameCyan/ccgui-plugin-live2d-pets](https://github.com/MurasameCyan/ccgui-plugin-live2d-pets)（Fork 参考：[HorizonZoot/ccgui-plugin-live2d-pets](https://github.com/HorizonZoot/ccgui-plugin-live2d-pets)）适配开发，专为 [Orca](https://github.com/stablyai/orca) 打造的无边框透明悬浮 Live2D 桌面伙伴插件（Windows 10/11）。

在 Orca 工作区角上放置一只可互动的 Live2D 桌宠：实时同步当前工作区或指定会话的思考、等待确认、出错、完成与空闲状态；支持摸头、摸手、摸腿、点身体、近场鼠标跟随、`Ctrl + 滚轮` 缩放、拖动贴边锚定、6 套性格人设，以及在插件设置内**一键切换 / 自动下载部署模型**。

[![CC GUI Live2D 桌宠动态演示：思考、工作、等待、完成与触摸互动](https://raw.githubusercontent.com/MurasameCyan/ccgui-plugin-live2d-pets/main/docs/media/hero.gif)](https://raw.githubusercontent.com/MurasameCyan/ccgui-plugin-live2d-pets/main/docs/media/hero.mp4)

[观看高清 MP4 演示](https://raw.githubusercontent.com/MurasameCyan/ccgui-plugin-live2d-pets/main/docs/media/hero.mp4) · 24 秒循环演示 · 无音轨

> 宣传图来自原项目 `ccgui-plugin-live2d-pets` 的 **ds-h-v3** 模型演示。本仓库与 Release **不打包任何第三方二进制模型文件**：默认使用 Live2D 官方免费示例经 CDN 直载，亦可在 Orca 设置页下拉选中原项目发布的社区模型一键自动下载并部署到本地。

---

## 安装与首次启用

### 方式一：从 Orca 社区插件商店安装
1. 在 Orca 中打开 **Settings → Plugins → Add marketplace**，添加社区目录：
   - URL: `https://github.com/stablyai/orca-community-plugins.git`
   - Ref: `main`
2. 搜索 **Live2D Pet** 并点击 **Install**，确认只读状态与插件配置权限（`agent:read`、`workspace:read`、`settings:own`）。
3. 点击 Orca 底部状态栏的 **`Live2D: 点击一键安装悬浮窗`**（或在命令面板执行 `Live2D Pet: Download / Repair Overlay Shell`），插件会自动从本仓库对应版本的 GitHub Release 下载约 `1 MB` 的透明悬浮窗外壳、校验 SHA-256 并立即启动桌宠（默认直载 Live2D 官方 `Hiyori` 示例模型）。

### 方式二：本地开发加载
```powershell
# 1. 编译原生 Win32 + WebView2 透明悬浮窗外壳 (~1 MB)
cd shell
cargo build --release
cd ..

# 2. 校验插件清单与目录规范
orca plugin validate .

# 3. 作为开发插件加载进 Orca
orca plugin dev load .
```

> 若国内网络访问 GitHub Release 较慢，可在 **Settings → Plugins → Live2D Pet** 中填写「GitHub 下载镜像前缀（可选）」后再点下载/切换。

---

## 显示与互动

- **工作区聚合 + 单会话精确锁定**：默认跟随当前聚焦工作区的最高优先级 Agent 状态（`waiting > error > thinking > done > idle`），右键角色可展开极简二级菜单锁定到任意指定会话（如某个 `pi` / `claude` / `antigravity` 会话）。
- **像素级智能穿透（Smart Click-Through）**：基于 WebGL 帧缓冲 Alpha 探测，透明区域 100% 穿透给底部 Orca 编辑器/终端，光标停在角色实体上时自动接管点击、拖拽与 `Ctrl + 滚轮` 缩放。
- **近场鼠标跟随**：以角色双瞳为中心划定近场感应圈，鼠标靠近时眼神与头部柔和跟随，移到远处代码区后平滑回正；动作播放（如唱歌循环/触摸反馈）期间自动避让防形变冲突。
- **工作区专属显隐 & 截图防消失**：切进 Orca「设置 / 插件中心 / 技能 / 自动化」等非工作区页面或切出 Orca 窗口时自动隐藏并停止渲染循环（后台零 GPU 占用）；按 `Win+Shift+S` 等截图遮罩唤起时保持角色可见。
- **六套性格人设**：温柔治愈、傲娇、元气、天然呆、三无、病娇（含思考/等待三段渐进台词），在 Orca 插件设置页切换即生效。

---

## 模型库（零体积直载 + 设置页一键下载部署）

打开 **Settings → Plugins → Live2D Pet → 模型选择** 即可热切换：

### 1. 内置 Live2D 官方示例（CDN 直载，免下载）
- `hiyori` — Hiyori（百瀬ひより）
- `haru` — Haru（春）
- `mao` — Mao
- `mark` — Mark
- `natori` — Natori

经 `cdn.jsdelivr.net` 直接加载，遵循 [Live2D 示例模型条款](https://www.live2d.com/eula/live2d-sample-model-terms_cn.html)（免费商用可，需标注著作权）。

### 2. 社区模型（设置页选中即自动从原项目 Release 下载、校验并部署）
本插件不二次打包以下模型；当你在设置页下拉选择对应项（或运行命令 `Live2D Pet: Download / Reinstall Selected Model Pack`）时，插件直接从上游 [MurasameCyan/ccgui-plugin-live2d-pets Releases](https://github.com/MurasameCyan/ccgui-plugin-live2d-pets/releases) 拉取 ZIP + SHA-256 校验并解压至 `%APPDATA%\orca\plugin-data\live2d-pet\models\`：

| 模型 | 预览（来自原项目） | 说明 |
| --- | --- | --- |
| **大肥鱼 `ds-h-v3`** | 同顶部动态演示 | 支持思考转 `Working` 唱歌循环与同步歌词、四部位互动 |
| **GPT · 白发龙角与云朵** (`gpt-little`) | [![GPT 姿态预览](https://raw.githubusercontent.com/MurasameCyan/ccgui-plugin-live2d-pets/model-gpt-little-20261130/previews/gpt-little.png)](https://raw.githubusercontent.com/MurasameCyan/ccgui-plugin-live2d-pets/model-gpt-little-20261130/previews/gpt-little.png) | 147 个分块网格，解压后约 30.9 MB |
| **Gemini · 紫发猫耳与星星** (`gemini-little`) | [![Gemini 姿态预览](https://raw.githubusercontent.com/MurasameCyan/ccgui-plugin-live2d-pets/model-gemini-little-20261130/previews/gemini-little.png)](https://raw.githubusercontent.com/MurasameCyan/ccgui-plugin-live2d-pets/model-gemini-little-20261130/previews/gemini-little.png) | 137 个分块网格，解压后约 24.9 MB |
| **Claude · 橙发读书** (`claude-little`) | [![Claude 姿态预览](https://raw.githubusercontent.com/MurasameCyan/ccgui-plugin-live2d-pets/model-claude-little-20261130/previews/claude-little.png)](https://raw.githubusercontent.com/MurasameCyan/ccgui-plugin-live2d-pets/model-claude-little-20261130/previews/claude-little.png) | 眼部差分与翻书姿态，解压后约 11.8 MB |

### 3. 自定义本地模型 / 远程 URL
将「模型选择」设为 **`custom`**，并在「自定义模型路径 / URL」中填入本地 `.model3.json` 文件路径、模型目录路径或任意 `https://` 模型地址即可热切换。

---

## 目录结构

- `orca-plugin.json`：Orca Manifest v2 插件清单（位于仓库根目录）
- `src/`：TypeScript `trusted-worker` 插件控制器、工作区/会话注册表与外壳/模型按需自举模块
- `web/`：WebView2 前端舞台、Cubism 5.3 R5 Web 运行时、近场视线跟随、动作编导与极简右键菜单
- `shell/`：Rust (`tao` + `wry` + `windows-rs`) 透明置顶悬浮窗外壳源码
- `.github/workflows/release-runtime.yml`：推送 `v*` Tag 时自动编译打包仅含外壳的 `orca-live2d-pet-shell-win-x64.zip`（~1 MB）及 `.sha256` 到 GitHub Releases

---

## 致谢与开源许可

- **上游致谢**：台词人设、Live2D Cubism 5.3 Web 渲染适配思路、模型清单与预览素材源自开源项目 [MurasameCyan/ccgui-plugin-live2d-pets](https://github.com/MurasameCyan/ccgui-plugin-live2d-pets)。
- **源码许可**：本仓库插件与原生外壳源码采用 [MIT License](LICENSE)。
- **第三方运行时**：`web/vendor/` 下的第三方脚本保留各自原始许可与版权通告（详见 `web/vendor/*.LICENSE*`）：
  - Live2D Cubism Core：Live2D Proprietary Software License（Redistributable Code）
  - Live2D Cubism Framework：Live2D Open Software License
  - PixiJS 6.5.10 / `@pixi/unsafe-eval` / `pixi-live2d-display`：MIT License
- **模型素材**：内置 5 款示例模型遵循 Live2D 示例模型条款；按需下载的 `ds-h-v3`、`gpt-little`、`gemini-little`、`claude-little` 模型包不自动适用本仓库的 MIT 许可，使用与再分发须遵守原素材权利人的授权。

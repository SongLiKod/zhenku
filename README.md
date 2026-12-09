# 帧库（Zhenku）

帧库是一个移动优先的跨端图片 / 视频**无损备份管理器**。本仓库实现了可直接运行的 Web 客户端：导入媒体后按字节无损切片、可选端到端加密、上传到存储后端、在线播放、原文件导出，并提供完整的设置、缓存、密钥与日志管理界面。

> 需求来源：`docs/zhenku-开发需求文档.md`
> 实现细节与 Web 端限制：`docs/实现说明.md`
> PRD 功能逐项对照：`docs/需求实现对照.md`
> 一刻相册接入方式分析：`docs/一刻相册接入分析.md`
> 移动端构建说明：`docs/移动端构建.md`
> 后端存储与 WebDAV 预设：`docs/后端存储.md`

## 快速开始

环境要求：Node.js 18+（推荐 20+）。项目零运行时依赖，无需构建。

```bash
npm start
# 打开 http://localhost:4173
```

可通过环境变量改端口 / 监听地址：

```bash
PORT=8080 HOST=127.0.0.1 npm start
```

默认只监听 `127.0.0.1`。如果确实需要手机通过局域网访问 Web 端，可显式设置 `HOST=0.0.0.0`，但 `/api/*` 代理也会对局域网开放，请只在可信网络使用。

运行语法检查与测试：

```bash
npm run check
npm test
```

版本号唯一来源是根目录 `version.json`：

```json
{
  "version": "0.1.22",
  "build": "2026-12-05 14:47"
}
```

只修改这个文件即可。前端运行时直接 `fetch` `version.json`；Tauri 配置通过 `"version": "../version.json"` 读取。`npm start`、`npm run dev`、桌面/Android 构建和 `npm test` 会自动把 `package.json`、`Cargo.toml`、`Cargo.lock`、`package-lock.json` 以及 README / docs 中的 APK 文件名对齐，不需要手动执行同步。

也可以一步修改 `version.json`：

```bash
npm run version:bump -- 0.1.22 "2026-12-09 00:26"
```

`npm test` 会校验 `version.json` 与所有派生位置一致。

测试覆盖 XChaCha20-Poly1305 RFC 向量与篡改检测、PBKDF2 派生、manifest 校验、无损切片重建、加密分片解密、密钥文件口令保护、随机分片、一刻相册相册解析/分页与 seek 时间轴映射。

## Windows 桌面端（Tauri 预览版）

仓库新增了 `src-tauri/` Tauri 2 桌面壳，复用现有 Web 客户端界面：

```bash
npm install
npm run desktop:dev       # 开发预览
npm run desktop:build     # 生成便携版 exe（不打包安装器）
```

- 便携版输出：`src-tauri/target/release/zhenku-desktop.exe`
- 已验证可生成并启动 Windows 桌面窗口。
- 桌面端新增能力：原生系统保存对话框（导出文件）、本机 FFmpeg 检测与手动选择 FFmpeg 路径、原生 HTTP 网络层（WebDAV 与一刻相册 Cookie 模式绕过浏览器 CORS）。
- 仍待实现：原生 FFmpeg 流拷贝 / 真实 HLS、SQLite、系统钥匙串、后台队列。当前桌面端能力仍以 Web 客户端为主，定位为 Windows 测试版。
- 安装器打包命令：`npm run desktop:installer`（需要联网下载 NSIS；若网络超时，可使用便携版 exe）。

## Android / iOS 移动端（Tauri Mobile）

移动端复用同一套 Web UI + Rust 原生能力，通过 Tauri 2 Mobile 打包：

- **Android APK 已生成**：
  `release/android/Zhenku-0.1.22-android.apk`
- release 构建，仅包含 `arm64-v8a`，适合大多数现代 Android 手机；使用 Android debug keystore 签名，仅用于测试。
- 构建命令（Windows + Android SDK/NDK）：

```bash
set ANDROID_HOME=%LOCALAPPDATA%\Android\Sdk
set NDK_HOME=%ANDROID_HOME%\ndk\26.3.11579264
npm run android:build
```

- **iOS**：需要 macOS + Xcode，Windows 无法生成/编译 iOS 工程。代码已按 Tauri Mobile 要求加入 `mobile_entry_point` 与移动端条件编译；在 Mac 上执行：

```bash
npm run ios:init
npm run ios:build
```

移动端能力说明：

- **Android 已集成 FFmpegKit**（`dev.ffmpegkit-maintained:ffmpeg-kit-full:8.1.7`），设置 → 关于页会显示 FFmpeg 可用版本，并提供“测试 FFmpeg”按钮执行原生 `-version`；
- 一刻相册 Cookie 模式在原生 App 内走 Rust 原生 HTTP，不需要代理；
- WebDAV 同样走原生 HTTP，不受浏览器 CORS 限制；
- 导出文件写入应用可访问的下载/文档目录；
- 仍是 Tauri 原生壳 + 系统 WebView，不是 Kotlin/Swift 手写 UI；
- FFmpegKit 运行时已接入，但把 FFmpeg 流拷贝/HLS 真正接入导入切片流水线仍需后续改造；系统相册权限、后台上传队列也尚未接入。

## GitHub Actions

`.github/workflows/build.yml` 包含：

- **Syntax & Unit Tests**：`npm ci`、`npm run check`、`npm test`；
- **Android APK**：安装 Java 17 / Rust / NDK / CMake，初始化 Tauri Android（如需要），构建 `aarch64` APK；
- **Windows EXE**：`windows-latest` 上执行 `npm run desktop:build`，打包 `Zhenku-<version>-windows.exe` 和便携 zip；
- **Publish Release**：推送 `v*` tag 或手动指定版本时，下载所有 artifact 并创建 GitHub Release。

Android 正式签名可选配置以下 Repository Secrets；不配置时会上传 unsigned APK：

- `ANDROID_KEYSTORE_BASE64`：release keystore 的 base64；
- `ANDROID_KEYSTORE_PASSWORD`；
- `ANDROID_KEY_ALIAS`；
- `ANDROID_KEY_PASSWORD`。

```bash
# 生成 base64 后填入 GitHub Secret
base64 -w0 zhenku-release.keystore > keystore.base64.txt
```

## 已实现功能

### 媒体库

- 视频 / 图片 / 其他文件的卡片与列表视图，统计总容量、加密数量、上传状态。
- 搜索、按类型 / 上传状态 / 加密状态筛选、按时间排序。
- 缩略图（浏览器生成海报帧）、失败占位、空状态与加载态。
- 媒体详情：源信息、分片列表、SHA-256、切片模式、上传进度、后端、错误信息。
- 删除、重试上传、下载索引、播放 / 导出。

### 云端库

- 媒体库顶部可切换 **本机库 / 云端库**，并选择 WebDAV 或一刻相册后端。
- 只读取云端索引和文件列表，**不写入本地 IndexedDB、不预下载分片**。
- 支持云端在线预览 / 播放：未加密素材通过本地虚拟 Range 流按需拉取分片；加密素材在支持 Service Worker 的客户端中通过“按 Range 解密流”按需解密分片，**点开即可起播并支持拖动进度条**，不需要等待全部分片。
- 只有点击 **“下载到本地”** 才会把完整文件保存到系统；不会自动生成本地媒体记录。
- 云端库每个媒体卡片/列表右侧有 **“⋯”操作菜单**：下载到本地、修改名称、删除云端文件。
  - 修改名称只更新索引中的显示名，不会重新编码；一刻相册会同时重命名对应相册；
  - 删除会删除该媒体的分片、封面和索引（一刻相册同时清理相册）；普通原始文件按 fsid / WebDAV URL 删除；
  - 所有操作都会二次确认（下载除外），删除不可撤销。
- 删除/重命名后会自动刷新云端列表，不会写入本地 IndexedDB。
- WebDAV 会扫描每个媒体目录中的 `manifest.json`；一刻相册会按相册/索引还原媒体，并额外展示云端普通图片 / 视频。
- **云端列表本地优先**：已上传到本机的媒体会直接使用本地索引显示，不再依赖远端目录扫描；WebDAV 被限流（HTTP 503 `BlockedTemporarily`）时仍会显示本地已知媒体并给出提示，一刻相册文件列表很长或限流时也会合并本地 manifest，避免“软件上传的媒体不显示”。
- **一刻相册跨设备列表**：除本地记录外，还会从**同一账号的相册列表**发现媒体——相册数量通常只有几十个，软件上传的媒体相册封面/索引直接指向 `_manifest` 文件，因此 Web / Android / 其它电脑即使没有本机记录，也能看到手机上传的媒体。索引优先通过相册 `dlink` 读取，绕过文件下载接口的 `50005` 限流；暂时读不到时先显示“索引待读取”占位卡片，限流解除后刷新即可加载为真实媒体。
- 一刻相册重新添加后端或换设备后仍能播放：远端分片解析不依赖后端 ID；相同内容被服务端去重时，会通过该媒体的相册补全分片与封面。相册解析现在会校验相册归属（上传时记录的 albumId / 索引 fsid / manifest 内的 mediaId），不会再拿任意相册的文件兜底，避免把别的媒体分片写进当前媒体；旧版错误映射会在读取时自动丢弃。
- **多后端播放回退**：同一媒体镜像到多个后端时，某个副本大小不符、分片缺失或解密失败会自动尝试下一个后端；加密分片优先使用已缓存的密文。云端列表会把本机记录中的其它 `backendIds` 合并进来，因此从一刻相册列表打开也能回退到 WebDAV。
- **云端列表两种模式**：默认“软件上传”只显示本应用上传的媒体（相册/本地索引），不会扫描整库；切换到“全部文件”才会额外加载云端普通图片和视频。列表按 **10 项滚动加载**，全部文件模式通过游标分页读取，避免一次拉取上万项导致一刻相册限流。
- 云端列表可刷新；搜索、类型和加密筛选同样适用。

### 导入与切片

- 拖拽 / 文件选择 / 移动端相册多选，支持批量队列、逐项进度、失败重试、取消与从处理队列移除。
- 模式 A：自定义大小的**字节级无损分片**；分片大小支持范围 1–200 MB（默认 5–8 MB），每个分片在范围内随机，避免所有文件等长、容易被识别为程序生成。
- 模式 B：在字节分片基础上生成 HLS 风格索引信息（Web 端不重新编码，见下方限制）；HLS 目标时长支持范围 1 秒–30 分钟（默认 4–8 秒），每个分片在范围内随机。
- 最后一个分片可能小于下限；分片字节总数始终与源文件完全一致。
- Web Worker 后台切片，失败自动回退主线程。
- 每个分片计算 SHA-256；播放 / 导出时逐片校验。
- 可选加密：分片与缩略图均使用 XChaCha20-Poly1305 加密，明文不落盘。
- 自动生成图片 / 视频缩略图；视频时长、分辨率探测。

### 上传与存储

- 统一存储适配器：`local`（IndexedDB）、`webdav`（真实 WebDAV）、`onedrive`（Microsoft Graph + 设备代码授权，实验性）、`google-drive`（Drive API + OAuth，实验性）、`pan123`（123 云盘开放平台，实验性）、`aliyun-drive`（阿里云盘开放平台，实验性）、`baidu-drive`（百度网盘开放平台，实验性）、`yike`（一刻相册演示 / 非官方 Cookie 真实模式）。
- **WebDAV 真实存储**：可配置服务器地址、用户名、密码；支持连接测试、上传、下载、HEAD、删除。桌面端通过 Rust 原生网络层访问，绕过浏览器 CORS；Web 端通过 `scripts/serve.mjs` 内置的 `/api/webdav-proxy` 同源代理转发，不再受 CORS 限制。设置页内置坚果云、Nextcloud、群晖、Seafile、Cloudreve、AList/OpenList、rclone、Koofr、pCloud、Yandex Disk、InfiniCLOUD 等预设；坚果云请填写 `https://dav.jianguoyun.com/dav/`，旧配置中的 `/zhenku` 等路径会自动纠正。
- **按媒体独立目录 + 自定义名称**：导入页每个文件都有“目录名”输入框；留空时默认使用原文件名（不含扩展名）作为目录/相册名，自定义时使用输入的名称。WebDAV 会创建该子目录并放入 `seg_0000.bin`、`manifest.json`、`poster.jpg`；一刻相册会创建同名相册。WebDAV 的上传根目录由配置的 WebDAV 地址决定。
- **一刻相册 Cookie 模式（实验性、非官方）**：使用你自己登录 photo.baidu.com 后的 Cookie 调用其网页端私有接口，真实上传到一刻相册。每个媒体会创建一个同名相册，作为该文件所有分片的独立目录；桌面端走原生网络，Web / 手机浏览器通过同源 API 代理（`scripts/serve.mjs` 已内置 `/api/yike-proxy`）。接口可能失效，且存在平台服务条款与账号风控风险。官方接入仍需百度网盘开放平台合作凭据。一刻相册不接受 `.webm` 等扩展名时会自动改用 `.mp4` / `.jpg` 重试（分片字节不变，索引仍记录真实 MIME），避免 `errno=50100/-7`。
- **多后端镜像上传**：导入页的存储后端支持多选；选中多个时，同一份分片 / 封面 / 索引会分别上传到每个后端。媒体记录保存 `backendIds`，播放和删除会自动遍历所有后端；某个后端失败会标记失败并可从断点继续。
- 上传队列：并发控制（1–32 路）、失败重试、断点续传（已存在的分片跳过）、暂停 / 继续、删除媒体时自动取消任务。
- 可选仅 Wi-Fi 上传；可配置默认后端。
- 本机 / 模拟延迟开关，便于演示不同网络条件。
- 本机存储、真实 WebDAV（含 AList/OpenList、rclone、Nextcloud、群晖等预设）、OneDrive（设备代码授权、实验性）、Google Drive（OAuth 授权码、实验性）、123 云盘（开放平台、实验性）、阿里云盘（开放平台 OAuth、实验性）、百度网盘（开放平台 OAuth、实验性）、一刻相册 Cookie 模式（实验性）已支持；S3 / OSS 对象存储仍为 P2 预留类型。夸克、天翼、蓝奏等无公开稳定 API 的平台可以经 AList/OpenList 或 rclone 作为 WebDAV 后端接入，详见 `docs/后端存储.md`。

### 播放与导出

- **快速在线播放（未加密素材）**：云端库点击视频 / 音频 / 图片时，应用会把分片清单注册为一个本地虚拟 Range 流；播放器只请求当前需要的字节范围，服务端再按需拉取对应分片，因此无需等待整个文件下载完成即可起播，并支持拖动进度条（seek）。
- **渐进播放（加密 / 未加密）**：未加密素材优先用分片 Blob 句柄或虚拟 Range 流；加密素材由 Service Worker 提供虚拟 Range 流，按播放 / seek 覆盖的分片逐个解密、校验并转发，只缓存少量明文分片，不再把 3GB 全文件重组到内存。HLS 模式 B 同样适用。不支持 Service Worker 的旧环境会自动回退到逐片解密重组。
- **视频全屏**：视频右上角提供全屏按钮，优先调用原生 Fullscreen API；在 Tauri Android WebView / 应用内浏览器不支持原生全屏时，自动切换为页面内全屏并显示“退出全屏”。双击视频也可以切换。
- **图片全屏**：图片预览右上角提供“全屏”按钮，也可以直接点击图片打开全屏灯箱；灯箱内双击可切换适应屏幕 / 原始尺寸，点右上角或按 Esc 关闭。
- **加密素材**：支持两种路径。支持 Service Worker 时使用虚拟 Range 流：播放器请求某个字节范围，Service Worker 只读取覆盖的分片，逐片解密、校验 SHA-256 后转发，并限制明文缓存（约 6 片 / 128MB）；不支持 Service Worker 时回退到逐片解密重组。密钥只存在于页面和 Service Worker 内存，不写入磁盘。
- 导出时还原原始字节，文件名与格式保持不变。
- 解密后的密文分片可进入缓存，缓存只保存密文，不保存明文；缓存上限 0–10240 MB（0 表示不缓存，默认 200 MB）。
- 桌面端 / 移动端由 Rust 内置的 `tiny_http` 提供 `127.0.0.1` Range 流；Web 端由 `scripts/serve.mjs` 提供 `/api/stream/*` 同源 Range 流。

### 安全

- 主密钥随机生成，使用口令派生 KEK（PBKDF2-SHA256，210,000 次）包装保存。
- **两种密钥模式（创建时选择）**：
  - **随机密钥（推荐）**：主密钥随机生成，口令只负责包装；安全性最高，换设备必须导入密钥文件。
  - **固定密码**：主密钥 = PBKDF2(口令, 固定盐)，相同口令在任何设备得到同一把密钥，换设备无需导入文件；安全性取决于口令强度。固定密码模式下可以在“修改密钥”里切换模式或更换口令。
  - 固定密码模式只对之后加密的素材生效；已有的随机密钥素材仍需导入原密钥。
- **修改密钥 / 切换模式**：设置 → 安全 → “修改密钥”。固定密码 → 随机密钥会保留当前主密钥，已有素材不受影响；随机密钥 → 固定密码或更换固定密码会生成新的主密钥，之前用旧密钥加密的素材将无法解密，操作前会弹确认，建议先导出当前密钥。
- **跨设备解密（随机密钥模式）**：主密钥是随机生成的，相同口令在不同设备上不会得到相同密钥。要打开另一台设备加密的素材，请在加密设备“设置 → 安全 → 导出密钥”，再在本机“设置 → 安全 → 导入备份密钥”。导入不同密钥时会提示替换本机密钥。
- 修改口令只需重新包装主密钥，已有加密媒体不会失效。
- 密钥可导出 / 导入；导出时可选文件口令保护（推荐），导入时先解开文件口令再导入主密钥。
- 支持手动锁定、自动锁定（含页面隐藏超时）、会话内记住解锁状态。
- 密钥指纹用于提示当前密钥是否匹配素材。
- 加密 AAD 绑定 `mediaId` 与分片序号 / 缩略图，防止分片互换或跨素材拼接。
- **云端凭据加密存储**：一刻相册 Cookie、WebDAV 密码 / 令牌使用浏览器生成的不可导出 AES-GCM 设备密钥加密后写入 IndexedDB；运行时在内存中解密。浏览器不支持 WebCrypto 时会回退明文并记录警告；清除应用数据会同时丢失设备密钥，需要重新填写云端凭据。
- **加密素材名称与封面保护**：加密素材上传的 manifest 不写源文件名明文，源文件名使用主密钥加密后放在 `privateMeta`；锁定状态下媒体库、详情页、播放器只显示 `enc_<随机标识>.bin`，封面显示锁定占位，索引 JSON 也会脱敏。输入密码解锁后才还原源文件名和原封面。
- **随机分片文件名**：新导入的素材为每个分片生成随机十六进制文件名，并记录在 manifest 的 `remoteName`；WebDAV / OneDrive / Google Drive / 123 云盘 / 阿里云盘 / 百度网盘会按该名称上传，不再使用固定的 `seg_0000.bin` 序列。旧版本 manifest 没有 `remoteName` / `privateMeta` 时自动回退旧的确定性分片名和 `source.fileName`，已有加密 / 未加密素材无需重新上传即可继续播放。

### 设置

- 外观：深色 / 浅色 / 跟随系统，四套主题色。
- 切片：默认模式、默认加密、分片大小范围、HLS 时长范围；模式 B 优先按时长范围随机切分，大小范围作为上传上限约束，实际范围会记录在 manifest 中。
- 上传：并发数、自动上传、仅 Wi-Fi、模拟延迟、默认后端。
- 缓存：容量上限、已用空间、清理缓存。
- 安全：创建 / 修改口令、锁定、自动锁定、会话记忆、密钥导入导出。
- 存储后端：添加 / 编辑 / 测试 / 删除一刻相册、WebDAV、OneDrive、Google Drive、123 云盘、阿里云盘、百度网盘等后端，并显示每个后端的媒体数量、占用体积和加密媒体数；WebDAV 支持坚果云、Nextcloud、群晖、Seafile、Cloudreve、AList/OpenList、rclone 等预设。
- 数据：导出媒体库索引、重建云端索引、清空媒体、恢复默认设置、彻底重置（含主密钥记录）。
- 诊断：运行日志查看 / 筛选 / 导出 / 清空。
- 关于：版本、能力说明与已知限制。

## 目录结构

```text
index.html                 应用外壳
sw.js                      Service Worker：加密素材按 Range 解密流
styles.css                 设计系统与响应式布局
app/
  main.js                  启动、路由、全局事件、自动锁定
  desktop.js               Tauri 桌面端桥接（保存对话框 / FFmpeg 检测）
  db.js                    IndexedDB 封装（元数据 / Blob / KV / 日志）
  bus.js                   轻量事件总线
  utils.js                 格式化、下载、文件类型等工具
  crypto/                  XChaCha20-Poly1305、KDF、编码与哈希
  core/                    元信息探测、切片器、分片引擎、manifest
  workers/slice-worker.js  后台切片 Worker
  adapters/                存储适配器
  services/                安全、上传、导入队列、播放、缓存、设置、日志、后端
  ui/                      组件、图标、密钥对话框、路由、页面
docs/                      需求文档与实现说明
scripts/serve.mjs          静态文件服务器 + 一刻相册代理 + 虚拟 Range 流
scripts/prepare-desktop.mjs 准备 Tauri 前端资源
src-tauri/                 Tauri 2 Windows 桌面工程
tests/                     Node 测试
```

## 使用建议

1. 首次进入先在**设置 → 安全**创建加密口令（可选，但推荐）。
2. 在**导入**页选择文件，确认分片模式、加密与目标后端。
3. 切片完成后可立即播放；开启自动上传时会进入上传队列。
4. 如需真实存储，在**设置 → 存储后端 → 添加 WebDAV** 选择服务预设（坚果云、Nextcloud、群晖、AList/OpenList、rclone 等）并填写账号；也可以在 Windows 桌面端为一刻相册选择“Cookie 真实模式”（非官方、实验性）。
5. 换设备或清理浏览器数据前，先导出加密密钥与媒体库索引。

## Web 端限制

- 浏览器不能调用 FFmpeg，因此模式 B 是“字节无损分片 + HLS 风格索引”，不是真正的 TS 封装 / HLS 转码。真正的 FFmpeg 切片属于桌面 / 移动原生端。
- Web 端只能按容器与 MIME 预检模式 B 适用性，无法读取真实视频编码、帧率与关键帧间隔；模式 B 会在设置的分片上限内按 `hlsDuration` 近似控制单片时长，但不会保证关键帧对齐。
- 未加密素材优先建立云端 Range 流（只登记分片地址，不下载分片），本地素材则按需读取分片 Blob 句柄；视频只拉取当前播放 / seek 需要的字节，不会等 200 片全部加载完成。分片地址解析并发进行，本地分片读取也限制并发。
- 加密素材在支持 Service Worker 的浏览器 / Tauri WebView 中同样支持按 Range 解密流：只读取当前播放 / seek 覆盖的分片，并缓存少量明文分片；不支持 Service Worker 的旧环境会回退到逐片解密重组。云端分片由页面通过桌面原生 HTTP / Web 同源代理代取，不把密钥写到服务端。
- 模式 B 的 `index.m3u8` 是 HLS 风格索引 / 导出文件，分片是字节无损块而不是 FFmpeg 封装的 MPEG-TS；播放仍通过应用内的虚拟 Range 流完成，不依赖外部 HLS 播放器。
- 本机后端是浏览器 IndexedDB 沙盒，清理站点数据会丢失；跨设备请使用真实云端适配器。
- 一刻相册官方没有面向个人开发者的公开 API；演示模式只复用本地存储。桌面端的 Cookie 模式使用用户自己的网页登录 Cookie 调用非官方私有接口，可能随官方改版失效，也可能违反服务条款并触发账号风控，请自行评估后再用于非重要账号。
- WebDAV 在纯浏览器端受 CORS 限制；桌面端走 Rust 原生网络层，不受浏览器 CORS 限制。WebDAV 凭据保存在本机 IndexedDB。
- 口令派生使用 PBKDF2-SHA256 代替 Argon2id（纯 Web、零依赖约束），参数与取舍见实现说明。

## 软件免责声明

本软件为个人兴趣爱好开发产物，仅供个人学习、娱乐、非商业性质免费使用。本人对本软件享有全部合法知识产权，**未经作者本人书面许可，任何单位及个人不得对本软件进行二次开发、修改、复刻、衍生创作，不得将本软件及相关资源用于商业盈利、引流变现、付费售卖等一切牟利行为**，严禁任何违规商用、二次开发及非法传播行为。本软件无任何商业用途及商业服务属性，使用者在使用本软件的过程中，需自觉遵守当地法律法规及网络使用规范。因违规使用、私自篡改软件内容、非法商用、不当操作软件所造成的一切直接或间接损失、法律责任、纠纷风险等，均由使用者本人自行承担，软件作者不承担任何连带法律责任与相关后果。凡下载、安装、使用本软件，即代表本人已完整阅读、理解并自愿接受本声明全部条款。

## License

仅用于需求演示与内部评估。

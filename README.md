# Scrcpy Deck · Web 多设备控制台

在浏览器里扫码连接、实时投屏并控制多台 Android 设备。视频采集、H.264 编码和 Opus 音频
完全复用官方 [scrcpy-server](https://github.com/Genymobile/scrcpy)，Node.js 只负责 ADB 隧道、
协议解帧、WebSocket 转发和多设备会话管理；**不做服务端转码，不引入 WebRTC，不修改 Android 端代码**。

> 已在 Redmi K60 / Android 15 / adb 37.0.3 / Chrome 上完成真实设备投屏、鼠标触摸和按键注入验证。

![dashboard](docs/dashboard.png)

## 功能

### 阶段一：单设备投屏与控制

- 官方 `scrcpy-server 3.3.4` 推送到 `/data/local/tmp/scrcpy-server.jar`，通过 `app_process` 启动
- `adb forward tcp:0 localabstract:scrcpy` 自动分配本地端口
- 服务端解析 scrcpy 的 codec/frame 元数据，把完整 H.264 access unit 转发给浏览器
- WebCodecs `VideoDecoder` + Canvas 实时渲染，`avc: { format: "annexb" }`
- scrcpy `audio=true` 采集手机系统输出，Opus 48 kHz 立体声通过 WebSocket 转发；
  浏览器用 `AudioDecoder` 解码、`AudioContext` 播放，只在打开控制页时出声
- 鼠标点击/拖拽 → Android 触摸事件，滚轮 → 滚动事件
- 键盘输入、返回/主屏/最近任务/音量/电源/旋转/通知栏快捷操作

### 阶段二：二维码无线配对

- 使用 `qrcode` 生成严格格式的 `WIFI:T:ADB;S:<name>;P:<password>;;`
- 在二维码展示**之前**启动 `_adb-tls-pairing._tcp` 与 `_adb-tls-connect._tcp` 监听
- 同时使用 `bonjour-service` 和 `adb mdns services` 两条发现链路
- 自动执行 `adb pair` → `adb connect`，实时推送配对状态
- `_adb-tls-connect` 广告可能在配对前就已存在，因此配对成功后主动查询已缓存的连接服务
- 支持 mDNS 被防火墙拦截时的手动 IP / 配对码 / 直接连接兜底

### 阶段三：多设备管理

- 卡片式设备矩阵，实时缩略画面来自同一路全分辨率解码流
- 每台设备服务端只维护 **一个** `ScrcpySession`，多个浏览器/标签页共享视频 fan-out
- 全屏控制视图独立画布，与缩略图共享同一个 `VideoDecoder`
- 设备离线自动停止会话、回收 adb forward；重新上线后可一键重连
- 无订阅者 60 秒后自动停止空闲会话，避免后台持续编码
- 设备旋转时从 SPS 检测新分辨率并重建解码器

## 开源与第三方组件

本项目是独立的社区项目，**不是 [Genymobile/scrcpy](https://github.com/Genymobile/scrcpy) 的官方项目**。
核心投屏能力复用官方 scrcpy-server；仓库内的 `server/bin/scrcpy-server-v3.3.4.jar` 是官方
v3.3.4 的未修改构建，启动参数和协议解析由本项目实现。

### 核心组件

| 组件 | 版本 / 来源 | 用途 | 许可证 |
| --- | --- | --- | --- |
| [scrcpy-server](https://github.com/Genymobile/scrcpy) | 3.3.4，官方 release | Android 端采集、H.264 编码、Opus 音频、控制注入 | Apache-2.0 |
| [Node.js](https://nodejs.org/) | 18+（运行环境，不随仓库分发） | 服务端运行时 | MIT |
| [Android SDK Platform-Tools / adb](https://developer.android.com/tools/releases/platform-tools) | 建议 35+（用户自行安装，不随仓库分发） | USB / 无线 ADB、端口转发、配对 | Apache-2.0 |

> scrcpy 的版权归 Genymobile 及 contributors 所有。本项目只调用官方 server，不修改其源码；
> 分发该 jar 时请保留上游的 Apache-2.0 许可证与版权声明。仓库内已附带
> [`server/bin/LICENSE-scrcpy`](server/bin/LICENSE-scrcpy)，上游仓库：
> <https://github.com/Genymobile/scrcpy>。

### 服务端 npm 依赖

| 包 | 用途 | 许可证 |
| --- | --- | --- |
| [express](https://www.npmjs.com/package/express) | HTTP API 与静态文件服务 | MIT |
| [ws](https://www.npmjs.com/package/ws) | WebSocket 视频 / 音频 / 控制通道 | MIT |
| [bonjour-service](https://www.npmjs.com/package/bonjour-service) | mDNS 配对与无线调试服务发现 | MIT |
| [qrcode](https://www.npmjs.com/package/qrcode) | 生成 `WIFI:T:ADB;...` 配对二维码 | MIT |

### 前端 npm 依赖

| 包 | 用途 | 许可证 |
| --- | --- | --- |
| [Vue 3](https://www.npmjs.com/package/vue) | 控制台 UI 与响应式状态 | MIT |
| [Pinia](https://www.npmjs.com/package/pinia) | 设备 / 配对 / WebSocket 状态管理 | MIT |
| [Vite](https://www.npmjs.com/package/vite) | 开发服务器与生产构建 | MIT |
| [@vitejs/plugin-vue](https://www.npmjs.com/package/@vitejs/plugin-vue) | Vue SFC 编译插件 | MIT |
| [@lucide/vue](https://www.npmjs.com/package/@lucide/vue) | 界面图标 | ISC |
| [concurrently](https://www.npmjs.com/package/concurrently) | 开发时并行启动前后端 | MIT |

### 浏览器标准能力

视频与音频播放使用浏览器原生 **WebCodecs**（`VideoDecoder` / `AudioDecoder`）、**Canvas**、
**WebSocket** 和 **Web Audio API**。这些是浏览器实现的标准 API，不是随本项目分发的第三方库；
其可用性取决于浏览器版本（当前推荐 Chrome / Edge）。

> 上表只列直接依赖。间接依赖及精确版本锁定见 [`package-lock.json`](package-lock.json)；
> 安装依赖后，每个 npm 包的完整许可证文本位于对应的 `node_modules/<package>/LICENSE`。
> 本项目没有使用 WebRTC，也没有引入 FFmpeg 或服务端转码库。
>
> 本项目自身代码目前未附带单独的开源许可证；如需复用本项目代码，请先联系仓库维护者。
> 上表第三方组件仍分别遵循其原始许可证。

## 环境要求

| 依赖 | 要求 |
| --- | --- |
| Node.js | 18 或更高（推荐 20/22 LTS） |
| adb | Android platform-tools，建议 35+；必须支持 `adb pair`（30+） |
| scrcpy-server | 已内置 3.3.4；也可用脚本下载 |
| 浏览器 | 支持 WebCodecs 的 Chromium：Chrome / Edge |
| 手机 | Android 11+，已开启开发者选项与无线调试 |
| 网络 | 电脑和手机在同一局域网，且未开启 AP 隔离 / VPN 干扰 |

> 首版视频链路依赖 WebCodecs；Safari/Firefox 的 MSE 回退属于阶段四可选项，当前版本会在页面顶部
> 明确提示不支持，不会静默黑屏。

## 一键启动（Windows）

双击项目根目录的 **[一键启动.bat](一键启动.bat)** 即可。启动器会自动：

1. 检查并安装 npm 依赖；
2. 在源码有更新或 `web/dist` 不存在时构建前端；
3. 在 `PATH`、常见 Android SDK 路径和 `ADB_PATH` 中查找 adb；
4. 找不到 adb 时，尝试把官方 platform-tools 下载到 `.tools/`（仅首次，约 8 MB）；
5. 启动 Node 服务，并在健康检查通过后**自动打开默认浏览器**跳到控制台；
6. 如果控制台已经在运行，则只打开页面，不重复启动服务。

启动后保持窗口开启，按 `Ctrl+C` 或关闭窗口即可停止服务。即使 adb 未配置好，页面也会打开并给出提示。

也可以手动运行启动脚本：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\launch-console.ps1
# 只启动、不打开浏览器：
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\launch-console.ps1 -NoBrowser
```

## 手动启动

开发模式：

```bash
# 1. 安装依赖
npm install

# 2. 确认 scrcpy-server 存在（仓库已内置时可跳过）
npm run fetch-server

# 3. 确认 adb 可用
adb version

# 4. 启动服务端 3210 + Vite 5173
npm run dev
```

浏览器打开 **http://localhost:5173**。

生产模式：

```bash
npm run build
npm start
# 打开 http://localhost:3210
```

也可以一条命令构建并启动：

```bash
npm run serve
```

### 找不到 adb 时

把 platform-tools 加入 `PATH`，或者显式指定：

**PowerShell**

```powershell
$env:ADB_PATH = "C:\path\to\platform-tools\adb.exe"
npm run dev
```

**cmd.exe**

```bat
set ADB_PATH=C:\path\to\platform-tools\adb.exe
npm run dev
```

**bash**

```bash
ADB_PATH=/path/to/platform-tools/adb npm run dev
```

### scrcpy-server 放置位置

```text
server/bin/scrcpy-server-v3.3.4.jar
```

官方下载地址：

```text
https://github.com/Genymobile/scrcpy/releases/download/v3.3.4/scrcpy-server-v3.3.4
```

SHA-256：

```text
8588238c9a5a00aa542906b6ec7e6d5541d9ffb9b5d0f6e1bc0e365e2303079e
```

`scrcpy-server` 的版本必须与启动参数中的版本完全一致，否则服务端会拒绝启动。换用其它 3.x jar
时需同时设置 `SCRCPY_SERVER_VERSION` 和 `SCRCPY_SERVER_JAR`，并确认协议与
`server/src/protocol.js` 匹配。

## 使用流程

### 二维码添加设备

1. 手机：设置 → 开发者选项 → 打开「无线调试」。
2. 电脑：点击页面右上角「添加设备」。
3. 页面会先启动 mDNS 监听，再显示二维码（二维码 2 分钟有效）。
4. 手机：无线调试 →「使用二维码配对设备」，用**这个页面内的扫码器**扫描二维码。
   不要用系统相机，也不要切出设置页面；离开该页面会关闭手机端的配对服务。
5. 页面状态依次显示：`等待扫码 → 正在配对 → 配对成功 → 正在连接 → 连接成功`。
6. 设备自动出现在设备矩阵，缩略图开始刷新；点击卡片进入全屏控制。

配对过程中不要关闭手机的无线调试页面。二维码过期后点击「重新生成」。

![pairing](docs/add-device.png)

### 手动连接

无法扫码时，在「添加设备 → 无法扫码？使用 IP 手动连接」中可以选择：

- **配对码模式**：填写手机 IP、配对端口、6 位配对码即可。连接端口可以留空，配对成功后
  服务端会通过 `_adb-tls-connect._tcp` 自动识别；识别失败时再填写无线调试主页显示的端口。
- **已配对，直接连接**：填写 IP 和连接端口，执行 `adb connect`。

注意：Android 无线调试有**两个不同的端口**：

| 端口 | 位置 | 用途 |
| --- | --- | --- |
| 配对端口 | 「使用配对码配对设备」弹窗 | 一次性配对握手，配对完成后失效 |
| 连接端口 | 「无线调试」主页的 `IP:端口` | 配对后 `adb connect` 使用，可能随开关无线调试变化 |

手动配对只强制要求配对端口和配对码，连接端口会自动识别。

### 已有 USB / Wi-Fi 设备

如果 `adb devices` 已经能看到设备，直接打开控制台即可。服务端轮询 `adb devices -l`，设备会自动
出现在列表中；首次打开某个设备的画面时创建该设备的 scrcpy 会话。

### 影院模式（看剧放大画面）

进入设备的全屏控制页后，右上角或右侧工具栏有「影院模式」按钮：

- 隐藏顶部栏、工具栏和手机边框，只保留视频画面；
- 按手机当前比例把画面放到最大，窗口两侧留黑边但不会裁切或变形；
- 右上角浮动按钮可旋转、返回或退出，按 `Esc` 也可以退出；
- 普通控制模式也减少了留白，画面比之前更大。

手机横屏时画面会接近显示器比例，放大效果最明显；可以先点工具栏的旋转按钮让手机横屏。

### 声音

- 声音来自手机**系统输出**（视频、音乐、游戏），不是电脑麦克风，也不会录进服务端。
- 只有打开某个设备的控制页时才会播放该设备的声音；回到设备列表会停止，避免多设备混音。
- 控制页右上角和影院模式浮动栏都有静音按钮。
- 如果听不到声音，先点一下画面或静音按钮（浏览器要求用户交互后才能启动音频），
  再检查浏览器标签是否静音、系统输出设备、手机媒体音量。
- 仅 Chrome / Edge 等支持 WebCodecs `AudioDecoder` 的 Chromium 浏览器支持声音。

## 常用操作

| 操作 | 效果 |
| --- | --- |
| 点击/拖拽画面 | 触摸按下/移动/抬起 |
| 滚轮 | 发送滚动事件 |
| 右键 | 返回 |
| 键盘字符 | 注入文本 |
| `Enter` / `Backspace` / 方向键 / `Tab` | 注入对应 Android 按键 |
| `Esc` | 返回 |
| 工具栏 | 返回、主屏、最近任务、音量、电源、旋转、通知栏、全屏 |

中文输入法组合输入暂未接入独立 IME 通道；可直接输入英文/数字，或后续在阶段四完善。

## 项目结构

```text
.
├─ 一键启动.bat                      # Windows 双击启动 + 自动打开浏览器
├─ scripts/launch-console.ps1         # 启动器逻辑：依赖/构建/adb/跳转
├─ server/
│  ├─ bin/
│  │  ├─ scrcpy-server-v3.3.4.jar    # 官方未修改 jar
│  │  └─ README.md                   # 来源与校验和
│  ├─ scripts/fetch-server.mjs       # 带镜像回退的下载脚本
│  ├─ src/
│  │  ├─ index.js                    # Express + HTTP + WS 入口
│  │  ├─ config.js                   # 端口、jar、编码参数
│  │  ├─ adb.js                      # adb 命令封装 / 设备与 mDNS 输出解析
│  │  ├─ ScrcpySession.js            # 单设备完整生命周期与双 socket 握手
│  │  ├─ DeviceManager.js            # 设备清单 + 会话 Map + 订阅与回收
│  │  ├─ PairingManager.js           # 二维码 / mDNS / pair / connect 状态机
│  │  ├─ WebSocketHub.js             # 单 WS 多设备路由、视频 fan-out、背压
│  │  └─ protocol.js                 # scrcpy 视频解帧 + WS 二进制协议
│  └─ test/                          # 协议、会话、adb 解析、配对测试
├─ web/
│  ├─ src/
│  │  ├─ App.vue                     # 仪表盘
│  │  ├─ components/
│  │  │  ├─ DeviceCard.vue
│  │  │  ├─ AddDeviceModal.vue
│  │  │  └─ ControlView.vue
│  │  ├─ lib/
│  │  │  ├─ control.js               # scrcpy 控制消息序列化
│  │  │  ├─ h264.js                  # Annex-B / SPS 解析
│  │  │  └─ stream-manager.js        # 每设备解码器 + 多 Canvas 渲染
│  │  └─ stores/console.js           # Pinia：WS 客户端 / 设备 / 配对
│  └─ test/
├─ docs/
└─ README.md
```

## 架构

```text
┌──────────────────────── Browser (Vue 3) ────────────────────────┐
│  Pinia store ── single WebSocket ── DeviceCard / ControlView     │
│        │                                  │                    │
│        └── binary video [serial, H.264] ──┴── per-device decoder │
│                                           └── shared canvases    │
└──────────────────────────────┬──────────────────────────────────┘
                               │ /ws
┌──────────────────────────────▼──────────────────────────────────┐
│ Node.js                                                         │
│  WebSocketHub ── subscriptions / fan-out / control routing      │
│       │                                                         │
│  DeviceManager ── Map<serial, ScrcpySession>                    │
│       │                  │                                      │
│  PairingManager      adb forward tcp:<port> localabstract:scrcpy│
│                              │                                  │
└──────────────────────────────┼──────────────────────────────────┘
                               │
┌──────────────────────────────▼──────────────────────────────────┐
│ Android / scrcpy-server 3.3.4                                  │
│  video socket  → codec meta + frame meta + H.264 Annex-B         │
│  control socket ← scrcpy binary control messages                 │
└─────────────────────────────────────────────────────────────────┘
```

### ScrcpySession 生命周期

```text
idle → starting → streaming → stopped
              ↘ error
```

启动顺序：

1. `adb push scrcpy-server-v3.3.4.jar /data/local/tmp/scrcpy-server.jar`
2. `adb forward tcp:0 localabstract:scrcpy`（adb 自动返回可用端口）
3. `adb -s <serial> shell CLASSPATH=... app_process / com.genymobile.scrcpy.Server 3.3.4 ...`
4. **按顺序连接 video TCP、audio TCP、control TCP，最后等待视频/音频 codec header**

第 4 步的顺序是关键：scrcpy-server 会先 accept video，再 accept audio，最后 accept control；
所有 socket 都就绪后才开始编码并写出 codec header。若顺序错误或先等 header 再连 control，
会形成死锁。项目中的 `_openSockets()` 在注释里记录了这个约束，集成测试也覆盖了该顺序。

启动参数：

```text
tunnel_forward=true audio=true audio_codec=opus audio_source=playback
control=true video=true video_codec=h264
max_size=1920 max_fps=60 cleanup=true log_level=info
send_device_meta=false send_dummy_byte=false
send_codec_meta=true send_frame_meta=true
```

- `send_dummy_byte=false` 省去首个空字节
- `send_device_meta=false` 省去 64 字节设备名
- `send_codec_meta=true` 视频保留 12 字节流头（codec id + width + height），
  音频保留 4 字节 codec id（Opus）
- `send_frame_meta=true` 保留每包 12 字节时间戳/标志/长度头，由服务端剥离
- 浏览器最终拿到的是 Annex-B H.264 access unit 和原始 Opus packet
- `audio_source=playback`（Android 13+）保留手机扬声器播放；部分 MIUI 用 `output` 会把
  `STREAM_MUSIC` 路由到 `remote_submix`，导致手机自身静音

### 视频转发协议

服务端 → 浏览器二进制帧：

```text
u8      kind = 1 (video)
u16     serial 字节长度
bytes   serial (UTF-8)
u8      flags: bit0 key, bit1 config, bit2 reset
u64     pts (microseconds, big endian)
bytes   Annex-B H.264 access unit
```

浏览器 → 服务端二进制帧：

```text
u8      kind = 2 (control)
u16     serial 字节长度
bytes   serial (UTF-8)
bytes   一条原始 scrcpy 控制消息
```

文本帧用于 `hello / device / video-config / pairing / error / subscribe / reconnect` 等控制面消息。

### 控制消息

触摸 32 字节、按键 14 字节、滚动 21 字节，均由浏览器按 scrcpy 的大端二进制格式生成；服务端只做
序列号路由，不重新编码控制内容。对应实现和逐字节测试：

- `web/src/lib/control.js`
- `web/test/control.test.js`

触摸坐标使用当前解码帧的宽度/高度作为 `screen_width`/`screen_height`，scrcpy-server 会映射到设备
原生坐标，因此 `max_size` 缩放和横竖屏旋转都不需要手工换算。

### 多客户端 fan-out

`ScrcpySession` 每台设备只有一个，WebSocketHub 把同一份视频包发给所有订阅该设备的浏览器。新
客户端加入时会：

1. 发送缓存的 SPS/PPS 和最近一个 IDR 关键帧；
2. 若尚未缓存关键帧，则请求一次关键帧；
3. 在关键帧到达前丢弃 delta 帧。

关键帧按设备缓存一份，新标签页无需重置编码器即可立即出画；慢客户端超过 4 MB 发送缓冲时会被
跳过并等待下一个关键帧，避免 Node 进程内存无限增长。

## 配置项

通过环境变量覆盖：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3210` | HTTP / WebSocket 端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `ADB_PATH` | `adb` | adb 可执行文件路径 |
| `SCRCPY_SERVER_VERSION` | `3.3.4` | 传给 app_process 的版本号 |
| `SCRCPY_SERVER_JAR` | `server/bin/scrcpy-server-v<version>.jar` | jar 路径 |
| `SCRCPY_MAX_SIZE` | `1920` | 视频最长边 |
| `SCRCPY_MAX_FPS` | `60` | 采集帧率上限 |
| `DEVICE_POLL_MS` | `3000` | `adb devices` 轮询周期 |
| `SESSION_START_TIMEOUT_MS` | `25000` | 单次会话启动超时 |
| `PAIRING_TIMEOUT_MS` | `120000` | 二维码有效期 |
| `IDLE_SESSION_STOP_MS` | `60000` | 无订阅者后停止会话的延迟 |

启动命令示例：

```powershell
$env:ADB_PATH = "C:\platform-tools\adb.exe"
$env:SCRCPY_MAX_SIZE = "1280"
$env:PORT = "8080"
npm start
```

## 测试

```bash
npm test
```

覆盖：

- scrcpy 3.x video header / frame header 增量解帧
- 双 socket 握手顺序、关键帧请求、控制写入（本地 TCP mock，不依赖真实手机）
- adb `devices -l` / `getprop` / `mdns services` 输出解析
- 二维码 payload、mDNS 生命周期
- 触摸/按键/滚动/文本的逐字节序列化
- Annex-B / H.264 SPS 解析（真实设备样本，自动检测旋转分辨率）

前端构建检查：

```bash
npm run build
```

## 常见问题

### 页面提示「未检测到 adb」

确认终端里 `adb version` 可执行；若没有加入 `PATH`，设置 `ADB_PATH` 后**重启 Node 服务**。
每次修改环境变量都需要重启服务端。

### `adb devices` 显示 `unauthorized`

在手机上确认「允许 USB 调试」弹窗。无线调试初次连接时，部分系统还会要求再次确认。

### 手机锁屏后设备离线，解锁后也回不来

这是无线调试的连接被 Android 休眠策略断开，不是网页把连接“关掉”了。锁屏后 Wi-Fi
省电、HyperOS 的后台限制或无线调试自身都会让 `_adb-tls-connect` 端口消失；USB 连接不受
这个影响。

1. 点亮并解锁手机，确认「开发者选项 → 无线调试」仍然是开启状态；
2. 在设备卡片或控制页点「重新连接」。服务端会重新查询 mDNS 的当前连接端口，并尝试
   上一次可用的 `IP:端口`（无线调试重启后端口可能变化，mDNS 查询会拿到新端口）；
3. 如果仍提示「手机仍不可达」，关闭再打开一次无线调试，等端口重新出现后再点重连；
4. 部分机型锁屏会关闭无线调试，需要在开发者选项里关闭 Wi-Fi 省电/后台限制，或改用 USB。

> 重连时服务端会把 `IP:端口` 形式的 adb transport 合并到原来的 mDNS 设备上，不会在
> 设备列表里多出一张重复卡片，也不会中断已经打开的控制页订阅。设备清单保存在
> `server/.runtime/known-devices.json`，重启服务后仍会显示离线设备卡片和「重新连接」按钮。

### 画面正常，但点击 / 滑动没有反应（小米 / Redmi / HyperOS）

这是手机系统拒绝模拟输入，不是网页没有发指令。表现为画面和 FPS 正常，但点击、拖拽、
键盘都没有效果；在电脑上执行下面的命令会看到 `SecurityException`：

```bash
adb shell input keyevent 3
```

如果报错包含 `Injecting input events requires ... INJECT_EVENTS`，说明 MIUI / HyperOS
的「USB 调试（安全设置）」没有真正作用到当前这条 ADB 会话。注意：即使开发者选项里
这个开关看起来是打开的，也可能需要重新触发一次。

处理顺序：

1. 开发者选项 →「USB 调试（安全设置）」：先关闭并确认，再打开并确认；
2. 重启手机（部分 MIUI 版本需要重启后才把权限应用到 `shell`）；
3. 重新打开无线调试并连接；必要时重新扫码配对；
4. 再次执行 `adb shell input keyevent 3`，不再报 `SecurityException` 即可正常点击。

如果仍然不行，用 USB 线连接电脑一次，保持「USB 调试」和「USB 调试（安全设置）」都
开启，在手机上允许 USB 调试，确认能控制后再切回无线调试。部分 HyperOS 版本还要求
登录小米账号后才能开启「USB 调试（安全设置）」。

### 配对成功但没有自动连接

Android 的 `_adb-tls-connect` 广告在配对前就已经存在，部分 mDNS 实现不会重复上报
"service added"。本项目会主动缓存并查询该服务，同时用 `adb mdns services` 兜底。如果仍然失败：

1. 保持手机无线调试页面打开；
2. 使用「手动连接」，填写无线调试主页显示的 `IP:端口`；
3. 检查 VPN、访客 Wi-Fi、AP isolation；mDNS 不跨子网。

### 扫码后没有反应

- 确认是在手机「无线调试 → 使用二维码配对设备」**页面内**扫描的，不是用系统相机；
  离开这个页面会关闭配对服务，电脑再连接就会报 `protocol fault`；
- 二维码只有 2 分钟有效期；
- Windows 防火墙需允许 Node.js 的 UDP 5353 多播通信；
- 某些路由器会过滤 mDNS；使用手动配对码模式。

### 扫码后报 `protocol fault (couldn't read status message)`

这不是二维码名字不对，而是 `adb pair` 连上了一个**已经关闭/过期的手机配对端口**。Android
在配对弹窗超时、退到后台或屏幕熄灭后，会关闭配对服务，但 mDNS 记录可能还会残留一会儿，
于是电脑能发现服务，真正握手时却被断开。

处理顺序：

1. 保持手机屏幕常亮并停留在「使用二维码配对设备」界面；
2. 出现该错误后，不要反复点「重新生成」，直接**重新扫描当前二维码**；1.0.5 起服务端会
   保持等待，收到新的配对端口后继续；
3. 如果仍然失败，重启手机，关闭再打开无线调试，重新扫码；
4. 仍然失败时改用「配对码模式」：填写手机 IP、配对端口和 6 位配对码，连接端口留空；
5. 部分机型需要先用 USB 连接并授权一次，再切回无线调试。

> 如果重新扫码后仍然在**当前同名端口**上报 `protocol fault`，再考虑 platform-tools 版本
> 兼容性；测试时要确保手机配对弹窗仍然打开，否则端口关闭会让任何 adb 版本都报同样的错。

### 手机一直显示「正在配对设备中」

通常不是电脑没收到广播，而是**手机扫描的是上一次生成的二维码**，服务端当前二维码的
`S`（服务名）和 `P`（配对码）已经变了。手机仍会广播旧的服务名，服务端不会用错误的
配对码去握手，于是两边互相等待。

处理顺序：

1. 在手机上退出当前的配对弹窗（返回「无线调试」主页），让旧的配对广播停止；
2. 在电脑页面点「重新生成」；
3. 重新打开手机「使用二维码配对设备」，扫描**当前屏幕上的**二维码。

服务端日志正常应出现：`发现配对服务 studio-...` → `配对成功 ...`。如果只看到
`发现连接服务` 而没有 `发现配对服务`，说明手机还没有进入扫码配对流程，或者扫码后
停留在了上一次的弹窗。

> 服务端只接受与**当前二维码同名**的配对服务。日志中的
> `忽略旧二维码的配对服务` 表示手机仍在广播上一次扫描残留的服务；这种服务会被
> 忽略，避免用旧配对码去握手而把当前二维码的配对流程打断。请关闭手机上的旧弹窗
> 后重新扫描当前二维码。

### 有设备卡片但一直黑屏

- 手机必须 Android 11+，且 scrcpy-server 版本与启动参数一致；
- 打开浏览器控制台查看 WebCodecs 错误；首版仅支持 Chrome / Edge；
- 检查 `adb forward --list` 是否存在残留转发。重启服务会自动清理并重新分配端口；
- 设备处于安全播放界面（如部分 DRM 视频）时，系统可能禁止截屏。

### 点击位置偏移

本项目使用服务端 codec header / SPS 提供的当前视频尺寸计算坐标，不依赖 `wm size`。如果出现偏移，
请确认浏览器页面没有对 Canvas 做非等比缩放，并检查设备是否刚完成旋转（等待下一帧即可）。

### 端口被占用

修改 `PORT`；Vite 开发端口在 `web/vite.config.js` 中调整。多个设备会话的本地转发端口由
`adb forward tcp:0` 动态分配，不会互相冲突。

## 安全说明

- 本工具面向**可信局域网**，默认没有登录鉴权。任何能访问服务端口的人都可以控制已连接设备。
  不要直接暴露到公网；需要远程访问时请置于带认证的反向代理或 VPN 后面。
- 配对密码只在 Node 进程内存和二维码中出现，不写入磁盘；日志会隐藏 `adb pair` 的密码参数。
- 设备控制流量只在浏览器、Node 服务和手机之间传输，不经过云端。

## 首版限制 / 阶段四

- WebCodecs 之外暂无 MSE 回退（Safari/Firefox）
- 音频目前只有 Opus + WebCodecs 方案，仅支持 Chromium 浏览器；没有独立音量滑杆（只有静音）
- 无剪贴板双向同步
- 无文件拖拽上传
- 无服务端录制 / 转码
- 中文输入法组合输入、复杂多指手势尚未完善
- 暂不支持同一设备多用户独立控制权限隔离

以上均可在此基础上继续迭代，且不会改变阶段一至三的 socket 与 API 结构。

## 仓库与 Git 回滚

GitHub 仓库：<https://github.com/DS-Dawn/ScrcpyDeckWeb>

```bash
git log --oneline
git checkout <commit>
```

首次从本地推送：

```bash
git remote add origin https://github.com/DS-Dawn/ScrcpyDeckWeb.git
git push -u origin main
```

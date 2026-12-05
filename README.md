# 实时数字人对话 · Digital Human Live

开源自部署的「实时数字人对话」全栈项目：浏览器 ↔ 自建后端 ↔ 实时数字人上游。**默认对接 Vidu S1 Live API（api.vidu.cn），同时支持切换到任意协议同构的自定义端点**（中转网关 / 私有化部署）。

音视频媒体流走阿里云 ARTC（低延迟 RTC），控制信令由后端代理桥接——**API Key 只存在于服务端，浏览器全程不接触密钥**。

![通话界面](docs/screenshot-call.png)

## 功能特性

- 🎙️ **实时语音 / 视频通话**：数字人形象 + 音色 + 人设 + 开场白，实时字幕转写，随时打断、文字插话（由数字人念出）
- 🗣️ **音色管理**：官方音色目录 + 上游音色合并展示；上传一段 10~60 秒录音即可克隆专属音色（浏览器内自动转为 16k 单声道 WAV，任何录音格式都能传）
- 👤 **联系人（数字人档案）**：可复用的人设 / 形象 / 音色 / 知识库组合，一键带入通话；支持 OpenAI 兼容端点的文字聊天；通话结束后转写自动回存联系人（幂等去重）
- 🕐 **通话历史**：会话状态、计费时长（上游返回的 billed_seconds）、挂断原因
- 🔒 **可选访问口令**：设置 `ACCESS_TOKEN` 即开启 Bearer 鉴权，不设则完全开放（内网自用）
- 🧩 **可插拔上游**：`LIVE_PROVIDER=vidu|custom`，自定义端点可配置基地址与鉴权头样式

已在生产环境验证过的机制（移植自实际运行代码）：一次性信令 ticket（SHA-256 存储 + 120s TTL + 原子消费）、上游 429/502/503/504 自动重试、僵尸会话定时清理、音色未激活 / 单活跃会话等业务校验。

## 架构

```
浏览器 (Vue3 + AliRTC Web SDK)
   │  REST /api/live/*            WebSocket /api/live/sessions/:id/signal?ticket=…
   ▼
本服务 (Node.js + Express + ws + SQLite)
   │  REST  {base}/live/v1/lives…  Authorization: Token <key>   ← Key 只在这里
   ▼  WS桥 wss://{base}/live/ws/live/connect?live_id=…&conn_id=…
实时数字人上游（Vidu S1 / 自定义兼容网关）
   │
   └─ 阿里云 ARTC 频道（音视频媒体流，点对点，不经过本服务）
```

## Windows 安装版

在 [GitHub Releases](https://github.com/xiaoyu-rainy-studio/digital-human-live/releases/latest) 的 **Assets** 下载 Windows x64 的 `Setup.exe` 安装文件并运行。启动软件后，在菜单「设置 → Vidu API Key」填入自己的密钥并保存。

桌面版由 Electron 加载 Vue 界面。界面经 IPC 调用应用服务，主进程管理 SQLite、Vidu 信令和 API Key，音视频仍由阿里云 ARTC SDK 处理。桌面程序启动时无需启动 Express 服务。

桌面版数据保存在 `%APPDATA%\Digital Human Live\data`。已有自部署数据时，退出两个应用后，可将原 `data` 目录复制到该位置。菜单「设置 → 打开桌面配置所在文件夹」可找到桌面版 `.env`。自定义上游与 OpenAI 兼容聊天使用下方的对应配置项，修改 `.env` 后重新启动软件。

使用音色克隆时，在桌面 `.env` 设置 `DHL_AUDIO_UPLOAD_URL`，指向可用的参考音频上传接口，例如自部署版的 `https://your-service.example.com/api/upload/audio`。接口应返回 `{"success":true,"data":{"url":"https://…"}}`，让上游能拉取上传后的音频。如上传服务要求 Bearer 口令，配置 `DHL_AUDIO_UPLOAD_TOKEN`。

依赖安装、构建、假上游冒烟测试和安装后的启动测试都在 [Windows installer 工作流](https://github.com/xiaoyu-rainy-studio/digital-human-live/actions/workflows/windows-installer.yml) 中执行。推送与桌面版本一致的 `vX.Y.Z` 标签后，工作流将通过测试的安装包上传到对应的 Release。当前安装包未签名。

## 自部署快速开始

要求：Node.js ≥ 20。

```bash
npm install                 # 安装依赖（workspaces：server + web）

cp .env.example .env          # 填入 VIDU_API_KEY（vda_ 开头）

npm run dev                 # 开发模式：后端 :8787 + 前端 :5180（已配代理）
# 打开 http://localhost:5180

# 生产模式：构建前端后由后端托管
npm run build
npm start                   # 打开 http://localhost:8787
```

> `start.bat` 用于已有 `runtime\node.exe`、`.env`、依赖与前端构建文件的旧版 Windows 压缩包。

端到端自检（内置假上游，不需要真实 Key）：

```bash
npm run smoke               # 23 项断言：创建会话→信令桥→文本→挂断→聊天→转写去重
```

> ⚠️ 浏览器麦克风/摄像头权限要求 **localhost 或 HTTPS**；RTC 媒体面依赖阿里云 ARTC，本项目的冒烟测试覆盖信令与业务链路，媒体面需用真实 Key 在真实浏览器中验收。

## 配置项（.env）

| 变量 | 说明 | 默认 |
|---|---|---|
| `PORT` | HTTP 端口 | `8787` |
| `DATA_DIR` | SQLite 与上传文件目录 | `./data` |
| `ACCESS_TOKEN` | 访问口令，留空=开放 | 空 |
| `LIVE_PROVIDER` | `vidu` / `custom` | `vidu` |
| `VIDU_API_KEY` | Vidu 密钥（vda_ 开头） | — |
| `VIDU_BASE_URL` / `VIDU_WS_BASE_URL` | Vidu 端点 | 官方地址 |
| `CUSTOM_LIVE_BASE_URL` / `CUSTOM_LIVE_WS_BASE_URL` | 自定义上游端点 | — |
| `CUSTOM_LIVE_API_KEY` | 自定义上游密钥 | — |
| `CUSTOM_LIVE_AUTH_HEADER` | 自定义鉴权头名 | `Authorization` |
| `CUSTOM_LIVE_AUTH_PREFIX` | 鉴权值前缀（`Token ` / `Bearer ` / 空） | `Token ` |
| `PUBLIC_BASE_URL` | 本服务公网地址；**音色克隆必填**（上游要公网拉取参考音频） | 空 |
| `OPENAI_BASE_URL` / `OPENAI_API_KEY` / `OPENAI_MODEL` | 联系人文字聊天（OpenAI 兼容），不配则隐藏该功能 | 空 |

## 自定义上游

任何与 Vidu Live API 协议同构的网关都能接：

```ini
LIVE_PROVIDER=custom
CUSTOM_LIVE_BASE_URL=https://your-gateway.example.com
CUSTOM_LIVE_WS_BASE_URL=wss://your-gateway.example.com
CUSTOM_LIVE_API_KEY=your-key
CUSTOM_LIVE_AUTH_HEADER=Authorization     # 鉴权头名
CUSTOM_LIVE_AUTH_PREFIX=Token             # 最终发送 Authorization: Token your-key
```

协议要求（REST + 信令 WS）：

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/live/v1/lives` | 创建 Live，返回 `{live:{id,status}, rtc:{app_id,channel_id,user_id,token,…}}` |
| GET | `/live/v1/lives/{id}` | 查询状态 / `billed_seconds` / `start_time` / `end_time` |
| GET | `/live/v1/voices` | 音色目录 `{voices:[{voice,language}]}`（失败可降级） |
| POST | `/live/v1/voices/clone` | 音色克隆 `{audio_url, voice, text, language}` |
| WSS | `/live/ws/live/connect?live_id=…&conn_id=…` | 信令（头鉴权），帧协议 type=1 conn_init / 5 hangup / 6 挂断通知 / 99 文字 |

## Docker 部署

```bash
cp .env.example .env && vim .env
docker compose up -d --build     # 端口 8787，数据持久化在 ./data
```

## 本地 API 一览

```
GET  /api/health                        健康检查（公开）
GET  /api/bootstrap                     能力开关（公开）
POST /api/upload/audio                  上传音色克隆参考音频 → 公网 URL
POST /api/live/sessions                 创建实时通话（返回 RTC 入会信息 + 信令 ticket 入口）
GET  /api/live/sessions?limit=          通话历史
GET  /api/live/sessions/:id?sync=       查询会话（sync=true 同步上游状态）
POST /api/live/sessions/:id/signal-ticket   换一次性信令 ticket（120s）
POST /api/live/sessions/:id/hangup      挂断（先下发 type5 信令再同步上游）
POST /api/live/sessions/:id/heartbeat   客户端心跳
GET  /api/live/voices                   音色目录（官方 + 上游 + 自定义）
POST /api/live/voices/clone             音色克隆
GET/POST/PUT/DELETE /api/live/contacts  联系人 CRUD
GET/POST /api/live/contacts/:id/messages    文字聊天（需配 OPENAI_*）
POST /api/live/contacts/:id/call-history    通话转写回存（按 source_event_id 幂等）
WS   /api/live/sessions/:id/signal?ticket=  信令桥
```

统一响应信封：`{success: true, data}` / `{success: false, message}`。

## 目录结构

```
server/                 Node.js + TypeScript 后端
  src/index.ts            入口：HTTP + WS + 静态托管
  src/live-service.ts     会话/音色核心业务
  src/signal-bridge.ts    浏览器↔上游 信令 WS 桥
  src/ticket-store.ts     一次性信令 ticket
  src/contact-service.ts  联系人 + 文字聊天
  src/cleanup.ts          僵尸会话清理
  test/smoke.mjs          端到端冒烟（内置假上游）
web/                    Vue3 + Vite 前端
  src/composables/useLiveSession.ts   通话状态机 + AliRTC 接入
  src/components/                     通话舞台 / 配置 / 音色 / 联系人 / 历史
```

## 常见问题

- **创建会话提示 API Key 未配置**：`.env` 未配置或服务未重启；`GET /api/bootstrap` 可查当前能力开关。
- **音色克隆被拒**：上游需要公网拉取参考音频，必须配置 `PUBLIC_BASE_URL`（或直接传公网音频 URL）；录音建议 10~60 秒清晰人声。
- **浏览器无法入会**：需 localhost / HTTPS 环境；AliRTC Web SDK 默认从阿里云 CDN 加载，可用构建变量 `VITE_ALIRTC_SDK_URL` 替换。
- **文字聊天不可用**：未配置 `OPENAI_BASE_URL/OPENAI_API_KEY/OPENAI_MODEL` 时该功能自动隐藏，不影响实时通话。

## License

[MIT](LICENSE)。上游服务的计费、账号与内容合规责任由部署者自行承担。

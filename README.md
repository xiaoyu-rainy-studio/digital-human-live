# 实时数字人对话 · Digital Human Live

开源自部署的「实时数字人对话」全栈项目：浏览器 ↔ 自建后端 ↔ 实时数字人上游。**默认对接 Vidu S1 Live API（api.vidu.cn），同时支持切换到任意协议同构的自定义端点**（中转网关 / 私有化部署）。

音视频媒体流走阿里云 ARTC（低延迟 RTC），控制信令由后端代理桥接——**API Key 只存在于服务端，浏览器全程不接触密钥**。

![通话界面](docs/screenshot-call.png)

## 功能特性

- 🎙️ **实时语音 / 视频通话**：数字人形象 + 音色 + 人设 + 开场白，实时字幕转写，随时打断、文字插话（由数字人念出）
- 🗣️ **音色管理**：合并展示官方音色、上游音色和本地克隆音色。参考录音需为 10～60 秒，原文件不超过 64 MB。浏览器优先转为 16 kHz 单声道 WAV，转换失败时可直传能读取时长的 WAV、MP3、M4A，上传文件不超过 10 MB。
- 👤 **联系人（数字人档案）**：复用人设、形象、音色和知识库，按联系人保存实时转写。可选配 OpenAI 兼容端点进行文字聊天。
- 🕐 **通话历史**：展开记录可同步上游状态、计费时长（`billed_seconds`）和挂断原因。界面计时从接通开始，实际计费以上游为准。
- 🔒 **可选访问口令**：设置 `ACCESS_TOKEN` 即开启 Bearer 鉴权，不设则完全开放（内网自用）
- 🧩 **可插拔上游**：`LIVE_PROVIDER=vidu|custom`，自定义端点可配置基地址与鉴权头样式

查询遇到网络异常或上游 429/502/503/504 时会自动重试。创建通话和克隆音色只在明确收到 429 时重试。遇到超时或断网，请先核对上游记录，避免重复提交。

## 通话与记录

1. 选择形象图片、粘贴剪贴板图片或填写公网图片地址。确认人设、音色和通话模式。人设和知识库拼接后最多 50000 个字符，超过时拨号前会提示精简。开场白只用于当前通话设置，留空时知识库仅作为人设背景。
2. 要复用当前配置，点击「保存为联系人」，填写姓名后点「保存并关联」。在联系人编辑器里将人设留空，可随姓名、关系、记忆和说话风格自动生成。通话页的临时调整只有点击「更新联系人」才写回档案。联系人列表支持置顶和按姓名、关系搜索。
3. 拨号前确认转写开关和保存位置。通话结束后可在通话页复制本次对话或导出 TXT，或从「历史」展开记录查看转写、同步状态和计费时长。只有上游明确返回 0 秒才显示零秒。每页显示 30 通，可加载更早的记录。
4. 从历史记录点击「带入通话设置」会载入联系人当前的档案和那次通话的语音或视频模式。载入档案会覆盖临时资料或清空开场白时，应用会先请求确认。载入后需手动拨号。
5. 在其他窗口修改或删除了联系人，可在「联系人」点「刷新」。找不到已关联的联系人时，通话设置会保留，解除关联或选择其他联系人后再拨号。

### 转写保存在哪里

| 拨号时的设置 | 保存方式 | 关页后如何查看 |
|---|---|---|
| 已关联联系人 | 网页由服务端、Windows 版由桌面主进程把收到的对话逐条写入 SQLite | 从「历史」点「查看本次转写」，或从联系人的「聊天」或「记录」查看全部对话，无需配置文字聊天 |
| 未关联联系人，开启「实时转写并保存到本机历史」 | 仅在当前设备的站点存储逐条保存已收到的文字 | 在同一浏览器和站点或同一桌面用户的「历史」点「查看本机转写」。结束后可单独清除这次本机转写，保留通话记录 |
| 未关联联系人，关闭转写 | 不在本机历史保留对话正文 | 仅有通话记录 |

「解除关联」保留当前设置，后续通话不再写入该联系人。新建联系人不会补录此前的对话。关闭语音转写后，已关联通话中主动发送的文字和上游仍返回的对话文字仍会记入联系人。转写按每页 50 条显示。

### 备份一通对话

在「历史」展开一通记录，点「查看本次转写」或「查看本机转写」，再选「复制本次转写」或「导出 TXT」。无需手动加载更早的消息。导出按对话顺序标注「我」和「数字人」，不包含系统提示、其他通话或文字聊天。TXT 为 UTF-8 明文，请妥善保管。清除应用内转写不会删除已下载的文件。

联系人历史只包含已写入的消息。若还有待补存内容，可先在通话页导出本次收到的文字，等补存成功后再从历史导出。读取联系人历史中途失败时不会下载残缺文件。本机历史使用打开转写时读到的内容，导出不上传正文。

### 断网后如何处理

- 关联通话中，只有未确认写入的转写会暂存在本机。请用同一浏览器配置和站点地址或同一桌面用户重新打开。通过口令验证、网络恢复或通话结束时，应用会核对原会话与联系人，再按消息 ID 补存。成功后删除本机暂存副本，也可点击「重新保存」。
- 服务或桌面程序异常退出后，如果联系人已有逐条保存的转写但缺少通话结束摘要，可在「历史」点「同步状态和计费时长」。确认通话已结束后，应用会补齐摘要，保留更新的聊天预览。
- 本机转写和待补存内容包含明文、消息时间及对应 ID。清除站点数据或关闭隐私窗口可能丢失这些内容。如提示仅存于内存，请在离开前重新保存，必要时先复制本次转写。上游未发出的语音转写无法找回。
- 断网后不会自动重拨。挂断未确认时，在「历史」中同步状态。如果仍有「重试挂断」按钮，点击后服务会先查询上游，避免重复挂断。该操作不会接管仍有信令连接的其他窗口。
- 连续 15 分钟没有心跳且仍无法查询上游时，本地会解除通话占用，历史显示「待核实」。这时上游可能仍在计费，请先核对状态。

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

在 [GitHub Releases](https://github.com/xiaoyu-rainy-studio/digital-human-live/releases/latest) 的 **Assets** 下载 Windows x64 的 `Setup.exe` 安装文件并运行。首次使用时，在通话页点击「配置 Vidu API Key」，或从菜单「设置 → Vidu API Key」填入密钥。保存后无需重启。

桌面版由 Electron 加载 Vue 界面。界面经 IPC 调用应用服务，主进程管理 SQLite、Vidu 信令和 API Key，音视频仍由阿里云 ARTC SDK 处理。桌面程序启动时无需启动 Express 服务。

桌面版数据保存在 `%APPDATA%\Digital Human Live\data`。已有自部署数据时，退出两个应用后，可将原 `data` 目录复制到该位置。菜单「设置 → 打开桌面配置所在文件夹」可找到桌面版 `.env`。自定义上游与 OpenAI 兼容聊天使用下方的对应配置项，修改 `.env` 后重新启动软件。

使用音色克隆时，在桌面 `.env` 设置 `DHL_AUDIO_UPLOAD_URL`，指向可用的参考音频上传接口，例如自部署版的 `https://your-service.example.com/api/upload/audio`。接口应返回 `{"success":true,"data":{"url":"https://…"}}`，让上游能拉取上传后的音频。如上传服务要求 Bearer 口令，配置 `DHL_AUDIO_UPLOAD_TOKEN`。

试听本地录音不会上传文件。提交克隆后，上游需通过公网地址读取录音。自部署上传目录中的文件不会自动删除，持有文件地址的人可直接访问。提交失败后在当前页面重试可沿用已上传的地址，重新选择文件可替换录音。若显示「结果待确认」，先刷新音色目录并核对上游记录，确认没有成功再手动重试。只有提供可用 HTTPS 样音的音色才会显示试听按钮。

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
npm run smoke               # 创建会话、信令、挂断、音色、聊天与转写去重
```

> ⚠️ 浏览器麦克风/摄像头权限要求 **localhost 或 HTTPS**；RTC 媒体面依赖阿里云 ARTC，本项目的冒烟测试覆盖信令与业务链路，媒体面需用真实 Key 在真实浏览器中验收。

## 配置项（.env）

| 变量 | 说明 | 默认 |
|---|---|---|
| `PORT` | HTTP 端口 | `8787` |
| `HOST` | 服务监听地址，使用 Compose 时指宿主机的绑定地址 | `127.0.0.1` |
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
CUSTOM_LIVE_AUTH_HEADER=Authorization
# 用引号保留前缀末尾的空格，最终发送 Authorization: Token your-key
CUSTOM_LIVE_AUTH_PREFIX="Token "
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

容器内固定监听 `0.0.0.0:8787`，Compose 默认映射到宿主机 `127.0.0.1:8787`。需要从其他设备访问时，先设置 `ACCESS_TOKEN`，再按需调整宿主机的 `HOST` 和 `PORT`，并通过 HTTPS 提供网页。

## 本地 API 一览

```
GET  /api/health                        健康检查（公开）
GET  /api/bootstrap                     能力开关（公开）
POST /api/upload/audio                  上传音色克隆参考音频 → 公网 URL
POST /api/live/sessions                 创建实时通话（返回 RTC 入会信息 + 信令 ticket 入口）
GET  /api/live/sessions?limit=          通话历史（summary=1 返回摘要，before=会话 ID 读取更早记录）
GET  /api/live/sessions/:id?sync=       查询会话（sync=true 同步上游状态）
POST /api/live/sessions/:id/signal-ticket   换一次性信令 ticket（120s）
POST /api/live/sessions/:id/hangup      挂断（历史重试可传 retry=true，先核实上游状态）
POST /api/live/sessions/:id/heartbeat   客户端心跳
GET  /api/live/voices                   音色目录（官方 + 上游 + 自定义）
POST /api/live/voices/clone             音色克隆
GET/POST/PUT/DELETE /api/live/contacts  联系人 CRUD
GET  /api/live/contacts/:id/messages        聊天和通话记录（sessionId 限定已绑定通话，before 读取更早记录）
POST /api/live/contacts/:id/messages        发送文字消息（需配 OPENAI_*）
POST /api/live/contacts/:id/call-history    通话转写回存（recovery=true 补存原会话消息，按事件 ID 去重）
WS   /api/live/sessions/:id/signal?ticket=  信令桥
```

统一响应信封：`{success: true, data}` / `{success: false, message}`。

创建已绑定会话时，`transcriptStorage: "bridge"` 表示支持逐条保存。网页客户端在信令 ticket 地址后追加 `&transcript=bridge` 启用。数字人文字帧和本地文字插话确认帧（`type: "dhl.text"`）携带 `receipt`，其中 `saved` 表示联系人消息是否已写入数据库。它不代表数字人已经朗读文字。旧客户端仍可通过原接口整段回存。

## 目录结构

```
server/                 Node.js + TypeScript 后端
  src/index.ts            入口：HTTP + WS + 静态托管
  src/live-service.ts     会话/音色核心业务
  src/signal-bridge.ts    浏览器↔上游 信令 WS 桥
  src/call-transcript.ts  逐条保存联系人转写和生成写入回执
  src/ticket-store.ts     一次性信令 ticket
  src/contact-service.ts  联系人 + 文字聊天
  src/cleanup.ts          僵尸会话清理
  test/smoke.mjs          端到端冒烟（内置假上游）
web/                    Vue3 + Vite 前端
  src/composables/useLiveSession.ts   通话状态与信令
  src/composables/aliRtc.ts           音视频环境检查与 AliRTC 接入
  src/composables/useTranscriptRecovery.ts  未确认消息暂存与补交
  src/components/                     通话舞台 / 配置 / 音色 / 联系人 / 历史
```

## 常见问题

- **创建会话提示 API Key 未配置**：`.env` 未配置或服务未重启；`GET /api/bootstrap` 可查当前能力开关。
- **音色克隆被拒**：上游需要公网拉取参考音频，必须配置 `PUBLIC_BASE_URL`（或直接传公网音频 URL）；录音建议 10~60 秒清晰人声。
- **浏览器无法入会**：需 localhost / HTTPS 环境；AliRTC Web SDK 默认从阿里云 CDN 加载，可用构建变量 `VITE_ALIRTC_SDK_URL` 替换。
- **文字聊天不可用**：请检查 `OPENAI_BASE_URL`、`OPENAI_API_KEY` 和 `OPENAI_MODEL`。未配置端点或密钥时，联系人仍可查看对话记录。

## License

[MIT](LICENSE)。上游服务的计费、账号与内容合规责任由部署者自行承担。

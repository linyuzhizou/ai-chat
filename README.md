# AI Chat · 流式响应 / 低延迟 / 多模态 学习项目

**客户端与服务端完全拆分**：Vue 3 + Vite + Vue Router + Pinia（`client/`）←→ Express 5 + SQLite（`server/`）。
参考 lobehub/lobehub 的相关实现（并非照搬架构），重点不是"能聊天"，而是把 **流式响应、低延迟渲染、多模态交互** 的每一条链路摊开来讲清楚，并且做成**可对照、可实验**的形态。

配套的「最佳实践 + 坑点清单」见 [docs/learning-notes.md](docs/learning-notes.md)，每条都指向本项目对应文件。

> 本项目是「Vue 前端 + Express / SQLite 后端 + SSE 流式代理」的全栈应用，无法放到纯静态托管（如 GitHub Pages）上直接运行。下面用 **运行录屏 + 截图** 做静态展示，实际体验请在本地按 [快速开始](#快速开始) 启动（零成本：`pnpm mock` + `pnpm dev`）。

## 效果展示

### 流式输出与低延迟渲染（Mock 网关，平滑渲染）

![流式输出录屏（含思考过程、Markdown 代码块与表格、TTFT / tok/s 指标）](docs/images/stream-demo.gif)

### 聊天主界面（深色主题：思考过程 + Markdown 代码高亮 + 表格 + TTFT / 总耗时 / tok/s / token 用量）

![聊天主界面](docs/images/chat-main.png)

### 联网搜索：回答附带「参考来源」（引用归一化为 `sources` 事件）

![联网搜索与参考来源](docs/images/chat-websearch.png)

### 多模态：图片输入（可粘贴 / 拖拽 / 选择）

![图片理解](docs/images/chat-vision.png)

### 模型与 Provider 配置（OpenAI 兼容 / Anthropic 兼容；Key 只存服务端，仅回显掩码）

![模型与设置对话框](docs/images/provider-dialog.png)

### 管理后台：概览（P50 / P95 TTFT、吞吐、错误率）与请求日志

![管理后台概览](docs/images/admin-overview.png)

![管理后台请求日志](docs/images/admin-logs.png)

> 以上截图与录屏均为 `pnpm mock` + `pnpm build && pnpm start` 的生产模式实拍，数据为 Mock 网关生成的演示会话，素材保存在 [docs/images/](docs/images/)。

## 架构一览

```
┌────────────────────────┐        /api/*（开发时经 Vite 代理）      ┌──────────────────────────┐
│  client/  (Vite 5173)  │ ─────────────────────────────────────▶ │  server/  (Express 3001) │
│  Vue 3 + vue-router    │ ◀───────────────────────────────────── │  路由 / SQLite / 代理     │
│  Pinia + Element Plus  │        JSON、SSE(text/event-stream)     │  流式透传 / 文件解析       │
└────────────────────────┘                                        └────────────┬─────────────┘
                                                                               │ Key 只在服务端
                                                                               ▼
                                                                 上游网关（OpenAI / Anthropic 兼容）
                                                                 或 scripts/mock-gateway.mjs
```

- **开发**：`pnpm dev` 同时启动 Express（3001）与 Vite（5173）；浏览器访问 http://localhost:5173 ，Vite 把 `/api` 代理到 3001。
- **生产**：`pnpm build` 产出 `dist/client`；`pnpm start` 以 `NODE_ENV=production` 启动 Express，除了 `/api/*` 还托管静态文件并做 SPA fallback（访问 http://localhost:3001）。

## 功能一览

| 模块 | 内容 |
| --- | --- |
| 聊天 | 会话列表 + 消息历史；乐观更新；停止/重新生成；刷新中断状态恢复（残留 `streaming` 标为 `interrupted`） |
| 流式核心 | 客户端 `fetch`+`ReadableStream` 自解析 SSE；OpenAI 兼容 / Anthropic 兼容两种协议归一化；错误分"首字节前 / 流中"两阶段 |
| 健壮性 | 首字节前失败自动重试（429/502/503/504/网络错误，2 次指数退避）；流中断按 `Last-Event-ID` 续传（服务端缓冲事件，20s 宽限期等重连）；空闲时发 `: ping` 注释心跳；主动停止走 `/api/chat/abort` 立即中止上游 |
| 低延迟渲染 | 文本平滑器（rAF + 自适应速度，可切 `smooth`/`raw` 对比）；Markdown 稳定段缓存；流式期间未闭合代码块不高亮；rAF 合帧 |
| 可观测性 | 每条回答显示 TTFT（前端 + 服务端对照）、总耗时、tok/s、usage；后台汇总 P50/P95 TTFT、错误率 |
| 模型配置 | **服务端 SQLite** 保存 Provider（名称、协议、**网关路径 baseURL**、**API Key**、**模型名列表**）；API 只回显 Key 掩码；编辑留空保留旧 Key；服务端"测试连接" |
| 联网搜索 | 模型能力「联网」+ 会话开关「联网搜索」双开关；OpenAI 兼容传 `web_search_options`、Anthropic 传 `web_search_20250305` 服务端工具；上游返回的引用（annotations / citations）归一化为 `sources` 事件并在消息下显示「参考来源」 |
| 多模态 | 图片输入（粘贴/拖拽/选择 → 压缩 → dataURL）、文档解析（PDF/DOCX/TXT/MD/CSV）、语音输入 STT（录音→转写回填）、语音播报 TTS（边生成边按句合成播放） |
| 管理后台 | `/admin` 概览；会话记录（只读详情、删除）；Provider 管理；请求日志（筛选/分页） |
| Mock 网关 | 无依赖脚本模拟 OpenAI/Anthropic/STT/TTS，含**故障注入**与协议边界（跨 chunk 汉字、CRLF、流中错误…） |
| 持久化 | `better-sqlite3`：providers / settings / conversations / messages / generations |

## 快速开始

环境要求：Node ≥ 22（推荐 24.x）、pnpm（`corepack enable && corepack prepare pnpm@latest --activate`）。

```bash
pnpm install
cp .env.example .env        # 可选：设置 ADMIN_PASSWORD

# 终端 1：启动 mock 网关（http://localhost:8787/v1）
pnpm mock

# 终端 2：同时启动 Express(3001) 与 Vite(5173)
pnpm dev
```

打开 **http://localhost:5173**（开发时客户端地址；服务端 API 在 http://localhost:3001），首次使用二选一：

1. **零成本体验**：点击右上角「模型」→ 弹出框里点 **「填充 Mock 网关示例（OpenAI 兼容）」** → 新增 → 测试连接 → 完成。
   之后可在同一弹窗再填一个 **Anthropic 兼容** 示例（`http://localhost:8787`，模型 `mock-claude`）对比两种协议。
2. **接真实网关**：新增 Provider，填名称、协议、网关路径（如 `https://api.openai.com/v1`、`https://openrouter.ai/api/v1`）、API Key、模型名（模型名原样作为请求的 `model` 字段），并勾选模型的「视觉 / 推理」能力。

管理员密码：在 `.env` 设置 `ADMIN_PASSWORD=xxx` 后访问 `/admin` 会要求登录（httpOnly cookie）；不设置则直接放行（启动日志有提示，仅适合本机）。

## 脚本

| 命令 | 作用 |
| --- | --- |
| `pnpm dev` | 同时启动服务端（tsx watch，3001）与客户端（vite，5173） |
| `pnpm dev:server` / `pnpm dev:client` | 分别单独启动服务端 / 客户端 |
| `pnpm build` | 构建客户端到 `dist/client` |
| `pnpm start` | 以生产模式启动 Express（托管 dist/client + API），默认 3001 端口（`PORT` 可改） |
| `pnpm preview` | `pnpm build && pnpm start` 一条命令 |
| `pnpm mock` | Mock 网关，默认 8787 端口（`MOCK_PORT` 可改） |
| `pnpm typecheck` | 客户端 `vue-tsc --noEmit` + 服务端 `tsc --noEmit` |

## 目录结构

```
client/                         # 纯 Vue 3 SPA（Vite）
  index.html                    # 入口 HTML
  tsconfig.json / env.d.ts
  src/
    main.ts                     # createApp + Pinia + vue-router + ElementPlus(zhCn)
    App.vue                     # <RouterView /> + ElConfigProvider
    router.ts                   # 路由表 + /admin 守卫 + 标题
    theme.ts                    # 暗色/亮色主题（html.dark）
    assets/main.css
    utils/
      api.ts                    # 极简 fetch 封装（替代 Nuxt 的 $fetch）
      sse-parser.ts             # 浏览器端解析 /api/chat 的归一化 SSE
      smooth-text.ts            # 文本平滑器（rAF + 自适应速度）
      markdown.ts               # markdown-it + shiki 懒加载 + 稳定段缓存 + 未闭合代码块不高亮
      sentence-split.ts         # 流式分句（TTS 用），剥离 Markdown，代码围栏内不切句
      image.ts                  # 图片压缩→dataURL、token 估算、字节格式化
      telemetry.ts              # TTFT / 总耗时 / tok/s 计算
    composables/
      useChatStream.ts          # 核心：发送/停止/重新生成 + 流读取 + 平滑 + 落库 + 埋点
      useTts.ts                 # TTS 播放队列（边生成边按句播报；无模型时降级 SpeechSynthesis）
      useStt.ts                 # MediaRecorder 录音 → 转写
      useAutoScroll.ts          # 贴底滚动（用户上滑即释放）
    stores/chat.ts              # Pinia：shallowRef 消息列表、配置、流式上下文
    components/
      ChatShell.vue             # 聊天页外壳（侧边栏会话列表 + 设置对话框）
      chat/                     # ChatMessages / ChatMessage / MessageContent / ReasoningBlock /
                                # ChatInput / AttachmentBar / VoiceRecorder / ModelPicker
      model/                    # ProviderForm / ProviderConfigDialog
    admin/AdminLayout.vue       # 后台侧边栏布局（<RouterView />）
    views/
      chat/ChatView.vue         # 聊天页
      admin/                    # index / conversations / providers / logs / login

server/                         # 独立 Express 服务
  index.ts                      # 入口：express.json({limit:15mb}) + 路由挂载 + 生产静态托管 + 兜底错误
  db.ts                         # SQLite 建表 + 查询封装（better-sqlite3；DB_PATH 可改）
  lib/
    chat.ts                     # ★ 流式代理核心：读首块→JSON 错误 / 归一化 SSE 写回
    upstream.ts                 # 出站请求构造与校验（assertSafeUrl、upstreamChat/Tts/Stt、错误读取）
    validation.ts               # zod schema（Provider 输入）
    admin-auth.ts               # 后台 HMAC cookie 鉴权 + requireAdmin 中间件
    http.ts                     # HttpError、parseBody、errorMiddleware、serveClient（SPA fallback）
  routes/
    api.ts                      # 所有 /api/* 路由（providers / settings / chat / audio / files /
                                # conversations / telemetry / admin）

shared/                         # 前后端共享（纯 TS，无框架依赖）
  types.ts                      # ProviderPublic、ChatMessage、NormalizedEvent、Settings、GenerationRecord…
  protocols/
    types.ts                    # ProtocolAdapter 接口
    sse-parse.ts                # 增量 SSE 解析（跨 chunk、CRLF、多行 data、宽松模式）
    sse-format.ts               # 归一化事件 → SSE 文本
    openai.ts                   # /chat/completions 请求构造 + delta 解析 + STT/TTS/models
    anthropic.ts                # /v1/messages 请求构造 + event 解析
    index.ts

scripts/mock-gateway.mjs        # Mock 网关（OpenAI + Anthropic + STT + TTS + 故障注入）
docs/learning-notes.md          # ★ 最佳实践 + 坑点清单
vite.config.ts                  # root=client，@/@shared 别名，/api 代理到 3001
```

## API 一览

| 方法 & 路径 | 说明 |
| --- | --- |
| `POST /api/chat` | **流式聊天代理**：首字节前失败返回 JSON 错误；成功返回 `text/event-stream`（`id: <runId>:<seq>` + `event: text / reasoning / usage / done / error`），响应头 `x-run-id`。body 为 `{ resumeRun }` 且带 `Last-Event-ID` 头时为**续传** |
| `POST /api/chat/abort` | 主动停止：`{ runId }` → 立即中止上游（不等宽限期） |
| `GET/POST /api/providers`、`PUT/DELETE /api/providers/:id`、`POST /api/providers/:id/test` | 模型配置 CRUD 与服务端连通性测试（Key 只存服务端，响应只含 `keyHint`） |
| `GET/PUT /api/settings` | 当前模型、渲染模式、STT/TTS 设置 |
| `GET /api/conversations`、`GET/PUT/DELETE /api/conversations/:id` | 会话列表与整条 upsert 落库 |
| `POST /api/telemetry/generation` | 一次生成的 TTFT / 耗时 / tokens / tok/s 埋点 |
| `POST /api/audio/speech` | TTS 代理（流式回传音频字节） |
| `POST /api/audio/transcriptions` | STT 代理（multipart → 上游） |
| `POST /api/files/parse` | 文档解析（PDF / DOCX / 纯文本） |
| `POST /api/admin/login`、`POST /api/admin/logout`、`GET /api/admin/session` | 后台登录态 |
| `GET /api/admin/overview`、`GET /api/admin/generations`、`GET /api/admin/conversations`、`GET/DELETE /api/admin/conversations/:id` | 后台统计与记录 |

## 对比实验清单（全部用 Mock 网关即可完成）

| 实验 | 做法 | 预期 |
| --- | --- | --- |
| 平滑 vs 原始渲染 | 右上角切换「平滑渲染 / 原始渲染」，发送同一条长问题 | smooth 逐字匀速；raw 能感到上游突发节奏（mock 每 35ms 一块） |
| 跨 chunk 汉字 | 任意一次流式输出（mock 按 61 字节切块写出） | 无乱码、无丢字（`TextDecoder stream:true`） |
| CRLF 事件 | 把模型名改成 `mock-crlf` | 仍正常解析 |
| 首字节前错误（鉴权） | Provider 的 Key 改成 `bad` 保存后发消息 | 消息内红色错误卡片（HTTP 502 `upstream_auth_error`），可换模型/重试 |
| 首字节前错误（流内） | 选模型 `mock-slow-first` | 服务端在首块前捕获 error 事件 → JSON 502（前端标为「首字节前错误」） |
| 首块超时 | Provider 的 Key 改成 `slow` 保存后发消息 | 30 秒后返回 504 `upstream_timeout` |
| 流中错误 | 选模型 `mock-fail-stream` | 已输出约一半内容后标红，**保留已收内容** |
| 网关忽略 stream | 选模型 `mock-json` | 服务端识别 `application/json` 响应并兜底转成归一化 SSE，气泡出现完整回答（一次性到达） |
| HTTP 200 + 错误 JSON | 选模型 `mock-200-error` | 首块前捕获 error → JSON 502，消息内显示上游错误信息 |
| 不规范 SSE（无空行分隔） | 选模型 `mock-loose-sse` | 宽松解析照常出字（text 事件 + done） |
| 取消与中断传递 | 生成中点「停止」 | 消息状态 `aborted` 并保留已生成内容；Network 有 `POST /api/chat/abort`；mock 终端打印 `客户端断开（aborted），已停止上游生成` |
| 首字节前自动重试 | DevTools 拦截 `/api/chat` 连续返回 502 两次后放行（或三次都 429） | 第 3 次成功出字；三次都失败时显示 429 错误，耗时约 1.5s（500+1000ms 退避） |
| 断线续传 | 生成中 DevTools 断网几秒再恢复（或拦截中断响应流） | 恢复后自动发 `{ resumeRun }` + `Last-Event-ID` 的 `/api/chat`，内容接着出、无重复；超过 20s 宽限期则服务端中止上游 |
| 注释心跳 | 上游发一段后空闲 4s（或设 `CHAT_HEARTBEAT_MS=1000` 观察） | 空闲期间收到 `: ping` 注释行，解析器忽略、不影响内容与指标 |
| Anthropic 协议 | 新增 Provider：协议 Anthropic、网关 `http://localhost:8787`、Key `test`、模型 `mock-claude` | 思考过程 + 正文流式输出、usage、done 正常 |
| 图片理解 | 粘贴一张截图发送（模型需勾选视觉，如 `mock-gpt`） | mock 回显「收到 1 张图片」；不勾视觉会在客户端/服务端被拦下并提示 |
| 联网搜索 | 模型勾选「联网」（mock 预设已勾）→ 输入框工具栏打开「联网搜索」→ 发送「今天有什么新闻」 | 正文带 mock 联网前缀，消息下出现「参考来源（2）」两条链接；刷新后来源仍在；关闭开关则无来源；模型未勾「联网」时服务端 400 `web_search_not_supported` |
| 文档解析 | 上传 PDF/DOCX/TXT 发送 | mock 回显「收到 N 份文档内容」 |
| 语音输入 | 点麦克风录音 → 停止并转写 | 转写文本回填输入框（不自动发送） |
| 语音播报 | 打开「自动朗读」后发送；或点消息上的播放按钮 | 按句依次播放（mock 返回 WAV 音调）；停止生成即停止朗读 |
| 配置安全 | DevTools 看 `GET /api/providers` | 只有 `keyHint`，无明文 Key；编辑时留空保存后仍能测试连接成功 |
| 后台 | 访问 `/admin`、`/admin/logs`、`/admin/providers`、`/admin/conversations` | 数字、日志、会话详情与刚才操作一致（TTFT 前端/服务端对照） |
| 生产模式 | `pnpm build && pnpm start`（默认 3001），用 `curl -N` 调 `/api/chat` | 事件逐块到达，响应头含 `text/event-stream`、`cache-control: no-cache, no-transform`、`x-accel-buffering: no` |

`curl -N` 示例（先启动 mock 与生产服务，并已在页面里配置好一个 Provider 拿到 `providerId`）：

```bash
curl -N --ssl-no-revoke -X POST http://localhost:3001/api/chat \
  -H 'content-type: application/json' \
  -d '{"providerId":"p_xxx","modelId":"mock-gpt","messages":[{"role":"user","text":"你好"}]}'
```

## 已知限制（刻意保留，便于学习）

- API Key 在 SQLite 中**明文**存储，仅适合本机学习；生产应加密（如 KMS/secret manager）或改为环境变量。
- 图片以 base64 dataURL 随 JSON 发送（`express.json({ limit: '15mb' })` 放宽上限）；更大规模应改为先上传拿 id。
- 历史消息中的图片不回传（避免请求体与上下文膨胀），只有最后一条用户消息的图片会发给模型。
- 单用户、无账号体系；后台仅一个共享密码。
- 这是一份 SPA（非 SSR）：首屏需等 JS 加载后请求会话详情。
- 工具调用 / 函数调用、RAG、图片生成等不在范围内（见 docs/learning-notes.md 的延伸阅读）。
- 仅 Chromium 系浏览器完整验证（MediaRecorder 的 webm/opus、createImageBitmap）。

# 学习笔记：流式响应 · 低延迟 · 多模态的最佳实践与坑点

每条尽量给出「为什么 / 在本项目哪里看」。用 `pnpm mock` + `pnpm dev` 按 README 的实验清单逐条验证。

---

## 1. 客户端为什么用 `fetch` + `ReadableStream`，而不是 `EventSource`

- `EventSource` 只支持 GET、不能带自定义请求头/请求体、错误模型粗糙（只能靠重连）、无法传 `AbortSignal`。
- 本项目用 `fetch('/api/chat', { method: 'POST', body, signal })` + `res.body.getReader()`：
  - 见 `client/src/composables/useChatStream.ts` 的 `streamAssistant`。
  - 类比 lobehub：`packages/fetch-sse/src/fetchSSE.ts` 自己用 `fetchEventSource`（基于 fetch 的 SSE 客户端），而非浏览器原生 `EventSource`。
- 同理，协议适配器在服务端（`shared/protocols/openai.ts` / `anthropic.ts`）把不同厂商的 SSE 归一化成同一组事件，前端只认识 `NormalizedEvent`。

## 2. SSE 解析的边界情况（必须全部处理）

| 边界 | 不处理的后果 | 处理方式 / 代码位置 |
| --- | --- | --- |
| 多字节 UTF-8 字符被拆在两个 chunk 之间 | 中文乱码（`�`） | `TextDecoder('utf-8', { stream: true })` + 流结束后 `decoder.decode()` 收尾：`server/lib/chat.ts`、`client/src/composables/useChatStream.ts` |
| 一条 SSE 事件被拆在多个 chunk 之间 | 事件丢失/JSON 截断 | 维护字符串缓冲，按 `\n\n` 切分，残余留到下次：`shared/protocols/sse-parse.ts`、`client/src/utils/sse-parser.ts` |
| `\r\n` / `\r` 行尾，且 `\r` 与 `\n` 分属两个 chunk | 把 `\r\n` 误拆成两次换行、事件边界错乱 | `pendingCR` 标记跨块 CRLF：`shared/protocols/sse-parse.ts` 的 `push()` |
| 一个事件里多行 `data:` | 只取第一行导致 JSON 截断 | `dataLines.join('\n')` |
| 注释行 `: keep-alive` | 被当成数据导致 JSON.parse 失败 | 以 `:` 开头的行跳过 |
| `data: [DONE]` | `JSON.parse('[DONE]')` 抛错 | 先判 `[DONE]` 再 parse：`shared/protocols/openai.ts` |
| `usage` 只在最后一个 chunk 出现（且 `choices` 为空数组） | 读不到用量 / 误把空 choices 当错误 | 先判 `json.usage`，再读 `choices[0]`：`shared/protocols/openai.ts` |
| 上游只给 `finish_reason` 不给 `[DONE]` 就断开 | 前端永远等不到 `done` | 解析器 `finish()` 兜底补发 `done`；服务端流结束时若没有 `done` 也补发：`server/lib/chat.ts` |
| Anthropic 的 `content_block_delta` 有 `type`（`text_delta` / `thinking_delta` / `signature_delta`） | 把思考签名当正文显示 | 按 `delta.type` 分发：`shared/protocols/anthropic.ts` |
| 上游流中途发 error 后断开 | 前端以为正常结束 | 记 `streamHadError`，不再补 `done`；前端收到 `error` 标红并保留已收内容（见 §6） |
| **网关忽略 `stream:true`**，返回 `Content-Type: application/json` 的完整 JSON | 逐行 SSE 解析什么都拿不到 → 空白"成功"气泡 | 服务端先看响应 `content-type`：不是 `text/event-stream` 就把整段原文包成一条 `data:` 事件交给解析器；OpenAI 解析器识别 `choices[0].message.content`（非流式形态）并转成 text + usage + done（`server/lib/chat.ts` 的 `isEventStream` / `drainNonSse`，`shared/protocols/openai.ts`） |
| **HTTP 200 但 body 是错误 JSON**（`{ error: { message } }`） | 同上，或误当成功 | 解析器产出 `error` 事件；若首块前就是 error，服务端仍返回 JSON 502（mock 模型 `mock-200-error`） |
| **HTTP 200 但 body 是乱七八糟的 HTML/文本** | 静默成功、气泡空白 | 解析器记下无法解析的片段，`finish()` 时若全程无任何内容产出则发 `error`（"上游返回了无法识别的内容：…"）；前端 `finalize` 再加一道兜底：`done` 且 text/reasoning 都为空 → 标为 `error` |
| **不规范 SSE：每个 `data:` 行后只有单个 `\n`，事件之间没有空行** | 按 `\n\n` 切分永远切不出事件，整条流丢光 | `sse-parse.ts` 的 `drainLoose()`：遇到"以单换行结尾、内容本身是完整 JSON 或 `[DONE]` 的 data 行"就立即派发（mock 模型 `mock-loose-sse`） |
| 非流式 JSON 用多行缩进格式化 | 单行 `data:` 拼接后 JSON 里带换行 | 服务端包成 data 时把换行压成空格（JSON 字符串之外换行不敏感）；仍无法解析时走上面的 error 兜底 |

我们现在就已经在用 Transfer-Encoding: chunked
server/lib/chat.ts 里只设置了 content-type: text/event-stream 和 cache-control，没有设 Content-Length，然后 res.write(...) 多次写入。Node 的 HTTP/1.1 实现看到「没有长度、分多次写」，就会自动加上 Transfer-Encoding: chunked。之前用 curl 测生产服务时响应头里就是：
```text
HTTP/1.1 200 OK
content-type: text/event-stream; charset=utf-8
transfer-encoding: chunked
```
所以「chunked」只是传输层怎么切包；「SSE」是应用层怎么表达“一条消息”。浏览器 fetch('/api/chat').body.getReader() 读的是去掉了 chunked 外壳之后的字节流，它根本不知道也不关心底下是不是 chunked。验证器（Vite 代理、Express）和 curl -N 看到的是一直有数据流式到达。
所以「普通 chunked」能不能用？
能，只要你在 body 里自己定一个消息格式——而最省事、最通用的选择恰恰就是 SSE 的 event:/data: 格式。换成 NDJSON 也完全可以，只是：
- 要把 event: text / reasoning / usage / done / error 编码成每行的 {"type":"text",...}；
- 解析器从「按空行切 + 解析 event/data」变成「按换行切 + JSON.parse」——其实我们的宽松模式 drainLoose() 已经在兼容这种形态；
- 丢掉 SSE 的规范（id/retry/注释心跳 : ping）和 EventSource 兼容性；
- 上游（OpenAI/Anthropic）本身就是 SSE，服务端读到的是 SSE，再转成 NDJSON 只是多一次格式转换。

一句话：chunked 解决“传输怎么分块”，SSE 解决“消息怎么分帧”，两者缺一不可；我们现在的 text/event-stream + 没有 Content-Length 的写法，底层就是 chunked。

验证：mock 网关 `scripts/mock-gateway.mjs` 故意把事件字节按 61 字节切块写出，并提供 `mock-crlf` 模型用 CRLF 分隔；也可用 `node` 直接对 `shared/protocols/sse-parse.ts` 逐字节喂入。

## 3. 渲染性能：流式卡顿的最大来源是「每个 token 都重渲染整段 Markdown」

链路：上游增量 → 改响应式状态 → 组件重渲染 → 重新 `markdown-it` 解析全文 → 代码高亮。

对策（按收益排序）：

1. **合帧**。`client/src/utils/smooth-text.ts`：字符队列 + `requestAnimationFrame`，每帧只吐一次，把一帧内多个网络 chunk 合并成一次状态更新。速度随积压长度自适应（积压越多吐得越快），延迟有界且观感匀速。移植自 lobehub `createSmoothMessage` 的指数逼近思路，但把初始速度从 10 提到 24 字符/秒、并加 `mode: 'raw'` 作为对照组。
   - 页面右上角「平滑渲染 / 原始渲染」切换：raw 模式保留每帧渲染的节流，但去掉字符队列，能看到上游突发节奏。
2. **消息列表用 `shallowRef` + 替换数组引用**（`client/src/stores/chat.ts`），避免深度响应式对整棵树做依赖追踪；流式更新只 `patchMessage(id, patch)`。
3. **Markdown 稳定段缓存**（`client/src/utils/markdown.ts` 的 `splitStableTail` / `renderStreamingMarkdown`）：最后一个空行之前的内容不会再变，缓存其 HTML；每次只重新渲染尾部。
4. **流式期间不对未闭合代码块做语法高亮**：`renderMarkdown` 在围栏个数为奇数时禁用 highlight（返回空串走默认转义），闭合后或消息结束后再交给 shiki；shiki 懒加载 + 语言按需 `loadLanguage`，加载完 `highlightVersion++` 触发一次补渲染。
5. **渲染层 rAF 节流**（`client/src/components/chat/MessageContent.vue`）：即使父组件在同一帧内多次触发，也只在下一帧渲染一次；流结束（`streaming=false`）时同步做一次最终全量渲染。
6. `markdown-it` 关闭 raw HTML（`html: false`）防 XSS；流式中的 `<script>` 只会以文本显示。

其他体验细节：

- **中文输入法组合态**：`keydown` 时检查 `e.isComposing || e.keyCode === 229`，否则拼音选词按 Enter 会误发送（`client/src/components/chat/ChatInput.vue` 的 `onKeydown`）。
- **自动滚动**：仅当用户本来就在底部（阈值 80px）时跟随；用 `scrollTop = scrollHeight` 而非 `scroll-behavior: smooth`（平滑滚动会和每帧内容增长互相打架）；用户上滑即释放，用 `wheel` 事件比等 `scroll` 更及时（`client/src/composables/useAutoScroll.ts`）。
- **textarea 自动高度**：`height='auto'` 再设为 `scrollHeight`，封顶 220px。

## 4. 低延迟要能被度量

- 每条回答底部显示：**首字延迟（TTFT）**＝请求发出 → 首个 `text`/`reasoning` 事件到达；**总耗时**；**生成阶段 tok/s** ＝ `completion_tokens / (总耗时 − TTFT)`（无 usage 时按字符估算并标注「估算」）。
- TTFT 同时显示**前端测得**与**服务端观测到的上游首块耗时**（`x-server-ttft` 响应头 + `done` 事件里的 `serverTtftMs`）：两者之差 = 中间链路的额外延迟，排查"慢在网关还是慢在我们自己"。
- 计算在 `client/src/utils/telemetry.ts`；落库由 `POST /api/telemetry/generation` 写入 `generations` 表；后台 `/admin` 汇总平均 / P50 / P95 TTFT 与平均吞吐。
- 边缘延细节：TTFT 只在第一个有内容的 `text`/`reasoning` 事件到来时记录（`store.markFirstContent()`），不会被 `ping`/空响应干扰；token/s 在生成时长 < 50ms 时不给值，避免除出天文数字。

## 5. 取消（停止生成）要全链路传递

链路：`AbortController.abort()`（`useChatStream.stop()`）→ 浏览器中止 `fetch('/api/chat')` → Node 端 `event.node.res` 的 `close` 事件（`!res.writableEnded` 表示客户端断开）→ `upstreamAbort.abort()` → 上游 `fetch` 被 abort → mock 网关 `res.on('close')` 打印 `客户端断开（aborted），已停止上游生成`。

- 服务端同时用了 `ReadableStream.cancel()` 和 `res.on('close')` 两道保险（`server/lib/chat.ts`）。
- 被中止的消息：状态 `aborted`，**保留已生成内容**并落库；TTS 队列立即清空并停止当前播放。
- 刷新页面时仍处于 `streaming` 的消息，在读取会话时被标记为 `interrupted`（`getConversation`）。
- 注意区分：`AbortError`（用户主动停止）≠ 网络错误 ≠ 上游错误。

## 6. 错误分阶段：首字节前 vs 流中

| 阶段 | 判定 | 服务端返回 | 前端表现 |
| --- | --- | --- | --- |
| 首字节前（上游非 2xx、连不上、超时） | HTTP 非 2xx + JSON `{ error: { code, message, status } }` | 映射：401/403→502 `upstream_auth_error`；429→429；400/422→400；连不上→502 `upstream_unreachable`；首块超时（30s）→504 `upstream_timeout` | 红色错误卡片，无部分内容，可重试/换模型（`error` 阶段为「首字节前错误」） |
| 首字节前但上游回了 200 且首块就是 error 事件 | 参考 lobehub `awaitFirstResponseChunk`：先读上游直到第一个实质事件，再决定是否返回 200 | 仍是 JSON 502 `upstream_error`（由 mock 的 `mock-slow-first` 模型触发） | 同上，避免"200 里塞 error"让前端难以区分 |
| 流中错误（已返回 200） | 已向浏览器写出 SSE，上游发 error 事件或断流 | 写 `event: error` 后关闭流（不补 `done`） | 保留已收内容，标红并提示「流中错误」 |

- 若在首块前就重试逻辑（本项目未做）：只对 §前两行 的失败重试；流中错误绝不自动重试（可能重复计费/重复内容）。
- 上游错误信息截断到 2000 字符再透传（`readUpstreamError`），避免把整页 HTML 错误响应塞给客户端。

## 7. 服务端（Express）流式代理的坑

1. **不要等全量**：`/api/chat` 要逐块读上游 reader → 转字符串 → 解析 → `res.write()` 写回，全程不缓冲全量；TTS 则是 `Readable.fromWeb(upstream.body).pipe(res)` 直接透传。
2. **背压**：Node 的 `res.write(chunk)` 返回 `false` 表示发送缓冲区已满；此时 `await` 一次 `drain` 事件（`server/lib/chat.ts` 的 `write()`），就不会在客户端消费慢时把上游内容无限堆在内存里。Express 直接操作 `res`，比 Nuxt 版的 `ReadableStream(pull)` 更直观。
3. **立刻 flush 响应头**：`res.writeHead(200, {...}); res.flushHeaders()`。不 flush 的话 Node 可能等第一个 body 块才发头，首包延迟白白变大。
4. **禁止中间层缓冲/压缩**：响应头 `Cache-Control: no-cache, no-transform`、`X-Accel-Buffering: no`、`Content-Type: text/event-stream; charset=utf-8`。若前面有 nginx：`proxy_buffering off; proxy_cache off; gzip off;`（gzip 会攒块，SSE 低延迟的隐形杀手）。**不要** 给 Express 加 `compression()` 中间件处理 SSE。
5. **请求体上限要自己设**：`express.json({ limit: '15mb' })`（`server/index.ts`）。默认 100kb，base64 图片分分钟超；超限时 Express 抛 `entity.too.large`，由兜底错误中间件转成 413 JSON。
6. **首块超时**：连接超时与首块超时是两回事；`FIRST_EVENT_TIMEOUT_MS = 30s` 从请求发出开始计时，收到第一个内容事件后清除（`timer = null`）。
7. **错误响应也要是 JSON**：`res.status(status).json({ error: { code, message, status } })`（`jsonError`）；不要在 `res.writeHead(200)` 之后再返回 JSON，所以所有"首字节前"的失败判断都必须在写头之前完成。
8. **SSRF 防线**：客户端只传 `providerId`/`modelId`，**绝不接受客户端传来的 URL 或 Key**；出站 URL 由数据库中的 `baseURL` 拼出，并校验只允许 `http/https` 且不含内嵌凭据（`isValidBaseURL`、`assertSafeUrl`）。
9. **multipart 用 multer**：STT 与文档解析用 `multer.memoryStorage()` 拿到 `req.file.buffer` 后按协议适配器重新用 `FormData` 组包发给上游（不能简单透传请求流）；组装 multipart 时不要手动设 `content-type`，让 fetch 自己带 boundary。
10. **客户端断开检测**：`res.on('close', () => { if (!res.writableEnded) abort() })`。Express 里用 `!res.writableEnded` 区分"客户端提前断开"和"正常写完结束"，正常结束时不会误触发 abort。
11. **Express 5 的 async 错误**：Express 5 会把 async 路由里 reject 的 Promise 自动交给错误中间件；本项目的 `HttpError` 和 zod 校验错误都走 `errorMiddleware` 统一转 JSON，不用每个路由写 try/catch。

## 8. 配置与安全

- Key 只保存在服务端 SQLite；`GET /api/providers` 返回 `ProviderPublic`（`keyHint` 如 `sk-…abcd` + `hasKey`），**任何接口都不会返回 `apiKey`**（`toProviderPublic`）。
- 编辑 Provider 时 Key 输入框留空 = 保留数据库原值（`server/routes/api.ts` 的 `PUT /api/providers/:id`），前端不显示明文 Key。
- "测试连接"由服务端用库里的 Key 发请求（`/api/providers/:id/test`），浏览器不接触 Key；Anthropic 没有 `/models` 就用一条 `max_tokens: 1` 的最小请求。
- 明文存储的风险：仅限本机学习；生产应加密或放 secret manager。导出/备份注意 `data/app.db` 含有 Key。
- 后台鉴权：设置 `ADMIN_PASSWORD` 后，`server/lib/admin-auth.ts` 用 `HMAC-SHA256(password, nonce)` 写 httpOnly cookie；`server/routes/api.ts` 中挂在 `/api/admin` 下的 `requireAdmin` 保护后台接口；`client/src/router.ts` 的路由守卫在未登录时跳转 `/admin/login`。未设置密码时放行并在启动日志警告。注意：`/api/providers` 本身没有鉴权（与 `/api/chat` 一样属于聊天端要用的接口），部署到公网前需要加访问控制——这是本项目的已知简化。
- **延伸：如果以后要改浏览器直连网关**：会遇到 CORS 预检（`Authorization` 头触发 `OPTIONS`）、网关需要 `Access-Control-Allow-Origin`；Anthropic 官方 API 浏览器直连还必须带 `anthropic-dangerous-direct-browser-access: true`。服务端代理天然规避这些，且 Key 不下发。

## 9. 多模态的坑

### 9.1 图片输入
- 粘贴/拖拽/选择统一走 `processImageFile`（`client/src/utils/image.ts`）：`createImageBitmap` 解码 → 长边超过 1568px 等比缩小 → `canvas.toBlob`（有 alpha 用 webp，否则 jpeg 0.85）→ dataURL；释放位图内存（`bitmap.close()`、`canvas.width = 0`）。
- **HEIC 等浏览器不能解码的格式**：`createImageBitmap` 抛错，必须给明确提示，不能静默失败。
- base64 dataURL 比二进制膨胀 ~33%；限制张数（4）与大小；`/api/chat` 放宽 body 上限到 15MB（`express.json({ limit: '15mb' })`）。更大规模应改为先上传拿 id 再传引用（未实现）。
- 历史消息中的图片不回传（只发最后一条用户消息的图片），避免上下文与请求体随轮次膨胀（`server/lib/chat.ts` 的 `trimmedMessages`）。
- 视觉能力校验：模型未勾选「视觉」时，聊天前端提示，服务端也返回 400 `vision_not_supported`（不能只靠前端拦）。
- 格式差异：OpenAI `{ type: 'image_url', image_url: { url: dataUrl } }`；Anthropic `{ type: 'image', source: { type: 'base64', media_type, data } }`（需要把 dataURL 拆成 mediaType + base64）。

### 9.2 语音输入 STT
- `MediaRecorder` 的 MIME 因浏览器而异：按 `audio/webm;codecs=opus` → `audio/webm` → `audio/mp4` → `audio/ogg` 顺序 `isTypeSupported` 挑一个；文件名后缀跟随 mime（`recording.webm` / `.mp4` / `.ogg`），有的上游按后缀判类型。
- 需要安全上下文（HTTPS 或 localhost）才能 `getUserMedia`；权限被拒（`NotAllowedError`）与无设备（`NotFoundError`）要分别提示。
- 录音结束转写结果**回填输入框让用户确认**，不要自动发送（转写可能出错）。
- 上传超时/失败的错误信息从服务端 JSON 透出。

### 9.3 语音播报 TTS（边生成边播）
- `client/src/utils/sentence-split.ts`：流式分句，**只取已完结的句子**（`Intl.Segmenter` 按句切分，中文句末标点直接切，英文 `.` 后必须有空白且前一个不是数字，避免切到 `3.14`）。
- 朗读前剥离 Markdown：代码块整体跳过、行内代码保留文字、链接保留文字去 URL、去掉 `#`、`>`、列表符号、表格竖线、粗斜体标记。代码围栏内不切句（未闭合的围栏会一直攒着，闭合后再处理）。
- 每凑齐一句立刻 `POST /api/audio/speech` → 服务端流式回传音频字节 → 浏览器 `res.blob()` → `new Audio(URL.createObjectURL(blob))` 顺序播放（`client/src/composables/useTts.ts` 的队列）。第一句的合成延迟 ≈ 首句完成的时间，而不是整段结束。
- 停止生成 / 新消息 / 手动停止 → `tts.stop()` 清空队列、中止在途 fetch、`audio.pause()`、撤销 objectURL；用 `generation` 计数器让过期的异步结果失效。
- 浏览器**自动播放策略**：自动朗读必须由用户手势开启（点开关或点发送），否则 `audio.play()` 会被拒绝（Promise reject `NotAllowedError`）。
- 没有配置 TTS 模型时降级到浏览器 `SpeechSynthesis`（`speakWithBrowser`），并同样处理 abort（`speechSynthesis.cancel()` 会触发 `interrupted` 错误，按 abort 处理而不是报错）。
- 流式 TTS 的常见坑：`MediaSource`/分块 MP3 拼接对编码格式有要求（MP3 帧有比特池，简单拼接可能爆音），本项目按句整段合成规避；若要更低延迟可研究 streaming audio API（如 OpenAI Realtime / 各家流式 TTS）。

### 9.4 文档解析
- `server/routes/api.ts` 的 `POST /api/files/parse`（multer 接收）：PDF 用 `unpdf`（限制页数 50 页，超出只取前 50 页并标注）、DOCX 用 `mammoth.extractRawText`、纯文本检查 UTF-8 乱码比例（`�` 占比 > 2% 报 415）。文件上限 10MB。
- 前端把提取的文本作为 `FileAttachment`，发送时由协议适配器包成 `<file name="...">…</file>` 放在用户消息前；解析后文本上限 60000 字符，超出截断并提示。
- 估算 tokens：中文 1 字≈1 token、其他 4 字符≈1 token（`estimateTokenCount`），UI 上标注为估算。
- 解析在服务端做：不受浏览器内存限制，也能复用 Node 解析库；解析失败的错误消息直接返回给前端。

## 10. 其他容易忽略的点

- **前后端分离**：客户端是纯 SPA（Vite + Vue Router + Pinia），服务端是独立 Express 进程。开发时后端跑 3001、Vite 跑 5173 并把 `/api` 代理到 3001；生产时 `server/index.ts` 用 `express.static` 托管 `dist/client` 并做 SPA fallback（非 `/api` 的 GET 返回 `index.html`）。
- **路由守卫**：`client/src/router.ts` 的 `beforeEach` 在进入 `/admin/**` 前请求 `/api/admin/session`，未登录跳转 `/admin/login`；真正的权限边界在服务端（`requireAdmin`）。
- **Element Plus**：`main.ts` 里 `app.use(ElementPlus, { locale: zhCn })`；暗色主题用 `html.dark` + `element-plus/theme-chalk/dark/css-vars.css`，shiki 用双主题（`--shiki-dark` 变量在 `html.dark` 下生效）。
- **Vite 代理与 SSE**：Vite 的 `/api` 代理不缓冲 `text/event-stream`；生产环境 Express 直接写 SSE，前面若再挂 nginx 需 `proxy_buffering off`。
- **`error` 阶段判定**：前端 `finalize` 里 `message.text ? '流中错误' : '首字节前错误'` 只是展示用，真正依据是"HTTP 是否非 2xx"。
- **文字里含 HTML**：`markdown-it({ html: false })` 防止模型输出里的 `<script>` 被执行；正文渲染用 `v-html` 前已由 markdown-it 转义。

## 11. 对照 lobehub 源码的出处

| lobehub 文件 | 借鉴点 | 本项目 |
| --- | --- | --- |
| `packages/fetch-sse/src/fetchSSE.ts` | `createSmoothMessage`（字符队列 + rAF + 自适应速度）、事件类型的定义（text / reasoning / usage / stop / error / base64_image…） | `client/src/utils/smooth-text.ts`、`shared/types.ts` 的 `NormalizedEvent` |
| `packages/model-runtime/src/core/streams/protocol.ts` | 把各家上游流归一化为统一的 StreamProtocol chunk | `shared/protocols/*`（`ProtocolAdapter`） |
| `packages/model-runtime/src/core/streams/protocol.ts` + `packages/model-runtime` 的 `awaitFirstResponseChunk` | 首字节前等待首块、首块前失败返回结构化错误 | `server/lib/chat.ts` 第 6 步 |
| `src/app/(backend)/webapi/chat/[provider]/route.ts` | 服务端持有 provider/key、`maxDuration`、错误统一 `createErrorResponse` | `server/lib/chat.ts`、`server/lib/upstream.ts` |
| `packages/fetch-sse/src/parseError.ts` | 从上游错误体提取可读信息 | `parseError`（`shared/protocols/openai.ts` / `anthropic.ts`） |

## 12. 断线续传、有限重试与注释心跳

这三件事解决的是"流式连接不可靠"：网络抖动、代理掐连接、网关限流。实现分布在 `server/lib/chat-runs.ts`（run 状态管理）、`server/lib/chat.ts`（chat handler + resume + abort）、`client/src/composables/useChatStream.ts`（客户端重试/续传循环）。

### 12.1 事件 id 与 run 缓冲（续传的基础）

- 每次生成创建一个 `run`（`run_<8位随机>`），响应头 `x-run-id` 告诉客户端；每个发给浏览器的事件带 `id: <runId>:<seq>`（从 1 递增），文本形态见 `shared/protocols/sse-format.ts` 的 `formatEvent(ev, id)`。
- 事件同时写进内存缓冲 `run.events`（序号 = 下标 + 1）。**不在数据库**里，进程重启即丢（学习项目够用；生产要持久化或改用 Redis）。
- 客户端解析器 `client/src/utils/sse-parser.ts` 现在会解析 `id:` 字段（之前丢弃了），并在 `handleEvent` 里按 seq 去重：`seq <= lastSeq` 的事件直接跳过——续传重放时防止重复追加 `delta`。

### 12.2 有限重试（只针对"首字节前"的失败）

- 什么时候重试：`fetch` 抛出网络错误，或 HTTP 状态是 429 / 502 / 503 / 504，**且我们还没有进入流阶段**（没拿到 200）。此时没有任何内容产生，重试安全。
- 重试几次：`MAX_PRE_FIRST_RETRIES = 2`，加上首次共 3 次请求；退避 `RETRY_BASE_DELAY_MS * 2^(n-1)`（500ms、1000ms），用可取消的 `sleep()`，用户点停止会立刻抛 `AbortError` 终止等待。
- 不重试的情况：`AbortError`（用户停止）、4xx 业务错误（400/401/404 等）、**已进入流阶段后的任何错误**（流中错误不能重来，否则内容重复/重复计费）。
- 重试与续传的分界：只要收到 200 且 `x-run-id` 存在，就记下 `lastEventId = "<runId>:0"` 作为续传锚点；之后哪怕第一个事件都没收到就断线，也能通过续传从 seq 1 开始重放（服务端缓冲里有）。
- 代码位置：`useChatStream.ts` 的 `for (let attempt = 0; attempt <= MAX_PRE_FIRST_RETRIES; attempt++)` 循环。

### 12.3 断线与 Last-Event-ID 续传

- **服务端不立刻中止上游**：客户端连接断开时，`res.on('close')` 触发 `detachSubscriber(run)` —— 只把订阅者摘掉，上游继续生成，事件继续进缓冲。开始 `RUN_GRACE_MS`（默认 20s，可用 `CHAT_RUN_GRACE_MS` 覆盖）的宽限期等重连；到期仍无人重连才 `abortUpstream.abort()`（避免白烧 token）。
- **客户端如何重连**：读流时若 `pumpStream` 抛错（网络中断）或流结束却没有 `done` 事件（连接被截断），进入 while 循环：等 `RESUME_DELAY_MS * n` 后 `POST /api/chat`，body 是 `{ resumeRun: runId }`，请求头带 `Last-Event-ID: <runId>:<lastSeq>`。最多 `MAX_STREAM_RESUMES = 3` 次。
- **服务端 resume 分支**：`chatHandler` 看到 body 里有 `resumeRun` 就走 `handleResume`：`parseLastEventSeq` 解析 `Last-Event-ID` 得到已收到的序号 `fromSeq`；`attachSubscriber(run, fromSeq, subscriber)` 把 `run.events.slice(fromSeq)` 重放给新连接，之后实时事件由 `emitEvents` 推给它。**不重新请求上游**，不重复计费。`run` 不存在（过期清理/进程重启）返回 404 `run_not_found`，客户端停止续传并报错（保留已收内容）。
- **宽限期与用户主动停止的区别**（重要）：
  - 用户点「停止」→ 前端先 `POST /api/chat/abort { runId }` → `abortRun` 立即 `abortUpstream.abort()`（不等宽限期）；前端同时 `abort.abort()` 本地 fetch。这样"停止"= 立刻停上游，不乱扣费。
  - 网络断开 → 只摘订阅、进宽限期；宽限期内重连上就继续，超时才中止上游。
  - 前端判断要不要续传：`sawDone === false && !streamError && !abort.signal.aborted`。用户停止时 `abort.signal.aborted` 为真，所以不会续传。
- **正常结束时服务端一定会发 `done`**（`finishRun` 前 `emitEvents` 补发 eof/done），所以"流读完但没有 done"就等价于连接被截断——这是续传循环的判定依据。
- 结束后的缓冲保留 `RUN_TTL_MS`（默认 120s，`CHAT_RUN_TTL_MS`）供迟到的续传（例如刚好在 done 时断线），到期 `runs.delete(run.id)`。

### 12.4 注释心跳

- `server/lib/chat-runs.ts` 在 `attachSubscriber` 时启动 `setInterval`（默认 15s，`CHAT_HEARTBEAT_MS`）：若距上次向该订阅者写数据已超过间隔的 80%（真的空闲），就 `subscriber.send(': ping\n\n')`。这是 SSE 注释行，客户端解析器 `rawLine.startsWith(':')` 直接跳过；不计入事件、不影响 TTFT。
- 目的：防止 nginx `proxy_read_timeout`（默认 60s）等中间层在模型长时间"思考"无输出时把连接掐掉。
- 停止条件：`detachSubscriber` / `finishRun` 里 `stopHeartbeat`；心跳只在有订阅者且 run 未结束时跑。

### 12.5 验证方法（本项目实测）

- 首字节前重试：浏览器 DevTools 里把 `/api/chat` 拦截成 502 两次 → 第 3 次放行 → 回答正常出现（若三次都 429 → 显示"模拟 429 限流"且总耗时约 1.5s = 500+1000ms 退避）。
- 断线续传：DevTools Network 里对 `/api/chat` 请求右键 "Block request URL" 或断网几秒再恢复 → 恢复后 Network 出现第二个 `/api/chat` 请求，请求头带 `last-event-id`、body 为 `{"resumeRun":"run_..."}` → 内容继续、无重复（检查渲染文本中首句只出现一次）。
- 取消：生成中点停止 → Network 出现 `POST /api/chat/abort`，mock 网关日志打印"客户端断开（aborted）"。
- 心跳：把上游改成"发一段后空闲 4 秒"，`CHAT_HEARTBEAT_MS=1000` 启动 → 时间线上每 1s 出现一条 `: ping\n\n`，随后第二段内容和 done 正常到达。

## 13. 允许模型联网搜索（能力开关 + 会话开关）

联网搜索不是"我们自己抓网页"（那需要额外的搜索 API Key 和服务），而是**让上游模型使用它自带的联网能力**。因此做成一"静"一"动"两个开关：

- **模型能力（静）**：Provider 里每个模型的 `capabilities.webSearch`（同视觉/推理），表示该模型/网关支持联网。在「模型与设置」编辑模型时勾选「联网」。服务端 `chat.ts` 会校验：对话开了联网但模型没勾 → 400 `web_search_not_supported`。
- **会话开关（动）**：`settings.webSearch`（默认 false），输入框工具栏的「联网搜索」开关，随每次 `POST /api/chat` 的 `webSearch` 字段发送；打开后保存到设置，刷新保持。

### 两种协议怎么"告诉"上游要联网

不同厂商没有统一字段，适配器各自构造（`shared/protocols/openai.ts` / `anthropic.ts` 的 `chatRequest`）：

| 协议 | 请求体里加什么 | 说明 |
| --- | --- | --- |
| OpenAI 兼容 | `web_search_options: {}` | Chat Completions 内置联网（gpt-4o-search-preview 等支持）；部分聚合网关会透传或忽略该字段 |
| Anthropic | `tools: [{ type: 'web_search_20250305', name: 'web_search' }]` | Anthropic 的**服务端工具**，模型自行决定是否调用；参考 lobehub `anthropicMessages/messages.ts` 的 `buildSearchTool`（它还支持 `max_uses`） |

`ProtocolAdapter.chatRequest(opts)` 的 `ChatRequestOptions.webSearch` 就是这两个开关“合”出来的布尔值（`useWebSearch = parsed.webSearch && modelConfig.capabilities.webSearch`）。注意：**不同网关对这两个字段的支持并不一致**——自建 newapi 之类的中转可能直接忽略或报错，这是对接时最先要验证的。

### 引用来源（sources）的流式传递与展示

带联网的回答，上游会在流里附带引用（OpenAI 叫 `annotations`，Anthropic 叫 `citations`），格式互不相同：

- OpenAI（流式 delta 或非流式 message 上）：
  ```json
  { "delta": { "annotations": [{ "type": "url_citation", "url_citation": { "url": "https://…", "title": "…" } }] } }
  ```
  → 归一化成 `{ type: 'sources', sources: [{ url, title }] }`（同一个 url 只发一次，跨 chunk 去重）。
- Anthropic：`content_block_delta` 里 `delta.type === 'citations_delta'` 且 `citation.type === 'web_search_result_location'`（含 `url/title/cited_text`）；`content_block_start` 的 `web_search_tool_result` block 也带结果列表。→ 同样归一化成 `sources` 事件。

链路上的几处改动：

1. `NormalizedEvent` 增加 `{ type: 'sources'; sources: WebSource[] }`；`sse-format.ts` 的 `formatEvent` 编码为 `event: sources\ndata: {"sources":[…]}`（也有 `id:`，续传时和别的缓冲事件一样重放）。
2. 服务端 `chat-runs` 的缓冲、`chat.ts` 的 `observe`（首个内容事件用于 TTFT，但 `sources` 不算“内容”所以不影响 TTFT）自动兼容新事件类型；`streamHadDone`/`streamHadError` 逻辑不变。
3. 客户端 `decodeNormalizedEvent` 解析 `sources`；`useChatStream.ts` 的 `handleEvent` 里按 url 去重后 `store.patchMessage(assistantId, { sources })` 立即展示；`finalize` 写回消息。
4. 持久化：`messages` 表新增 `sources TEXT` 列（JSON）；旧库用 `PRAGMA table_info(messages)` 检查后 `ALTER TABLE messages ADD COLUMN sources TEXT` 自动迁移（见 `server/db.ts` 的 `openDb`）。`/api/conversations/:id` 的 zod schema 也允许 `sources`。
5. 展示：`ChatMessage.vue` 在正文下方、「指标条」之前渲染「参考来源（N）」有序列表（`target="_blank" rel="noopener noreferrer"`）。
6. Mock 网关 `scripts/mock-gateway.mjs` 对两个协议模拟：OpenAI 请求带 `web_search_options` 时，分两次发 `annotations`（第二次故意重复第一个 url 验证去重）；Anthropic 请求 tools 含 `web_search_20250305` 时，在正文里穿插两次 `citations_delta`。

### 验证（实测）

- 接口：OpenAI 协议开联网 → `sources` 事件 2 次（第二个 chunk 去重生效）+ 正文带 mock 前缀；Anthropic 协议 → 同样 2 次 `sources`；模型未勾「联网」时发 `webSearch: true` → 400 `web_search_not_supported`；`settings.webSearch` PUT/GET 持久化；带 `sources` 的会话 PUT 后重新 GET 能读回；旧库自动补 `sources` 列。
- 浏览器（无头 Chrome）：工具栏出现「联网搜索」开关（模型无能力时禁用并提示）；打开开关 → 设置变 true → 发送 → 消息下显示「参考来源（2）」和两条可点击链接；刷新后截图级确认 `.msg-sources` 仍在（来自 getConversation 的 sources）。

import type { Request, Response } from 'express'
import { z } from 'zod'
import { createSSEParser, type SseEvent } from '../../shared/protocols'
import type { ChatMessageInput } from '../../shared/protocols/types'
import type { NormalizedEvent } from '../../shared/types'
import { readUpstreamError, resolveProvider, upstreamChat } from '../lib/upstream'
import {
  RUN_GRACE_MS,
  RUN_TTL_MS,
  abortRun,
  attachSubscriber,
  createRun,
  createSubscriber,
  detachSubscriber,
  emitEvents,
  finishRun,
  getRun,
  parseLastEventSeq,
  type ChatRun,
} from './chat-runs'

// undici 的 fetch Response 与 DOM 的 Response 类型在 Node 里名字相同；
// 用别名区分"express 的响应对象"和"上游 fetch 的响应对象"
type UpstreamResponse = globalThis.Response

/**
 * 核心流式聊天代理（Express 版）。
 *
 * 数据流：
 *   浏览器 POST /api/chat
 *     → 服务端从 SQLite 取 provider（含 Key）与模型
 *     → 用协议适配器构造上游请求
 *     → 等待上游首块（首字节前失败 → JSON 错误）
 *     → 归一化事件以 SSE 写回浏览器（text / reasoning / usage / done / error）
 *
 * 本版新增三件事（见 docs/learning-notes.md §12）：
 *   1. 每个事件带 `id: <runId>:<seq>`，并缓冲在内存里
 *   2. 客户端断开后不立即中止上游，给 RUN_GRACE_MS 宽限期；带 `Last-Event-ID` 重连即续传
 *   3. 空闲时每 HEARTBEAT_INTERVAL_MS 写一行注释 `: ping` 保活（防止代理空闲超时）
 *
 * 取消传递：
 *   - 用户点「停止」→ 客户端调 POST /api/chat/abort { runId } → 立即中止上游
 *   - 网络意外断开 → 宽限期结束仍无人重连 → 中止上游
 */

const MAX_BODY_BYTES = 15 * 1024 * 1024 // 图片走 base64 JSON 会膨胀 ~33%
const FIRST_EVENT_TIMEOUT_MS = 30_000 // 等待上游首个实质事件的超时

const messageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  text: z.string().default(''),
  reasoning: z.string().optional(),
  attachments: z
    .array(
      z.discriminatedUnion('kind', [
        z.object({
          kind: z.literal('image'),
          dataUrl: z.string(),
          mediaType: z.string().default('image/png'),
          name: z.string().default('image'),
          width: z.number().default(0),
          height: z.number().default(0),
        }),
        z.object({
          kind: z.literal('file'),
          name: z.string(),
          text: z.string(),
          pages: z.number().optional(),
          truncated: z.boolean().optional(),
        }),
      ]),
    )
    .optional(),
})

const requestSchema = z.object({
  providerId: z.string().min(1),
  modelId: z.string().min(1),
  messages: z.array(messageSchema).min(1),
  maxTokens: z.number().int().positive().max(64000).optional(),
  temperature: z.number().min(0).max(2).optional(),
  /** 对话级「联网搜索」开关（最终是否联网还要看模型是否具备 webSearch 能力） */
  webSearch: z.boolean().optional(),
})

/** 续传请求：只有 runId（在 Last-Event-ID 头里带上次收到的事件 id） */
const resumeSchema = z.object({
  resumeRun: z.string().min(1),
})

function jsonError(res: Response, status: number, code: string, message: string): void {
  if (res.headersSent) return
  res.status(status).json({ error: { code, message, status } })
}

function mapUpstreamStatus(status: number): { http: number; code: string } {
  if (status === 401 || status === 403) return { http: 502, code: 'upstream_auth_error' }
  if (status === 429) return { http: 429, code: 'upstream_rate_limited' }
  if (status === 400 || status === 422) return { http: 400, code: 'upstream_bad_request' }
  if (status === 404) return { http: 404, code: 'upstream_not_found' }
  return { http: 502, code: 'upstream_error' }
}

const SSE_HEADERS: Record<string, string> = {
  'content-type': 'text/event-stream; charset=utf-8',
  // 禁止中间层缓存/转换（压缩、缓冲）——SSE 低延迟的关键
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
}

export async function chatHandler(req: Request, res: Response): Promise<void> {
  // 续传请求走单独分支：不需要重新校验 messages
  if (req.body && typeof req.body === 'object' && 'resumeRun' in req.body) {
    return handleResume(req, res)
  }

  // ── 1. 读取并校验请求体 ──
  let rawLength = 0
  try {
    rawLength = JSON.stringify(req.body ?? {}).length
  } catch {
    rawLength = 0
  }
  if (rawLength > MAX_BODY_BYTES) {
    return jsonError(res, 413, 'payload_too_large', `请求体过大（>${Math.round(MAX_BODY_BYTES / 1024 / 1024)}MB）`)
  }
  let parsed: z.infer<typeof requestSchema>
  try {
    parsed = requestSchema.parse(req.body)
  } catch (e) {
    const msg = e instanceof z.ZodError ? e.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') : 'JSON 解析失败'
    return jsonError(res, 400, 'invalid_request', msg)
  }

  // ── 2. 从 DB 取 provider（Key 只存在于服务端） ──
  let provider: ReturnType<typeof resolveProvider>
  try {
    provider = resolveProvider(parsed.providerId)
  } catch (e) {
    const err = e as { statusCode?: number; code?: string; message: string }
    return jsonError(res, err.statusCode ?? 400, err.code ?? 'provider_error', err.message)
  }
  const modelConfig = provider.models.find(m => m.id === parsed.modelId)
  if (!modelConfig) {
    return jsonError(res, 400, 'model_not_found', `模型 ${parsed.modelId} 不在 Provider「${provider.name}」的模型列表中`)
  }
  if (!provider.apiKey && provider.protocol === 'anthropic') {
    return jsonError(res, 400, 'missing_api_key', '该 Provider 未配置 API Key')
  }

  const messages = parsed.messages as ChatMessageInput[]
  const lastUser = [...messages].reverse().find(m => m.role === 'user')
  const hasImages = Boolean(lastUser?.attachments?.some(a => a.kind === 'image'))
  if (hasImages && !modelConfig.capabilities.vision) {
    return jsonError(res, 400, 'vision_not_supported', `模型 ${modelConfig.id} 未标记视觉能力，请在模型配置中开启 vision 或移除图片`)
  }
  // 只保留最后一条用户消息的图片（历史图片不再回传，避免上下文与请求体膨胀）
  const trimmedMessages: ChatMessageInput[] = messages.map((m, i) => {
    if (m.role !== 'user' || i === messages.length - 1) return m
    const attachments = m.attachments?.filter(a => a.kind !== 'image')
    return { ...m, attachments: attachments?.length ? attachments : undefined }
  })

  // 联网搜索：对话开关打开 + 模型具备 webSearch 能力才真正启用
  if (parsed.webSearch && !modelConfig.capabilities.webSearch) {
    return jsonError(res, 400, 'web_search_not_supported', `模型 ${modelConfig.id} 未开启联网搜索能力，请在模型配置中开启「联网」或关闭联网开关`)
  }
  const useWebSearch = Boolean(parsed.webSearch && modelConfig.capabilities.webSearch)

  // ── 3. 创建本次生成的 run（事件缓冲 + 取消控制器） ──
  const upstreamAbort = new AbortController()
  const run: ChatRun = createRun(upstreamAbort)
  let clientGone = false
  let timedOut = false
  // 首块（返回 200）之前客户端断开：直接中止上游，没有必要进宽限期
  const onEarlyClose = () => {
    if (!res.headersSent && !res.writableEnded) {
      clientGone = true
      upstreamAbort.abort()
    }
  }
  res.on('close', onEarlyClose)

  let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    timedOut = true
    upstreamAbort.abort()
  }, FIRST_EVENT_TIMEOUT_MS)

  const requestStarted = Date.now()

  const failBeforeStream = (status: number, code: string, message: string) => {
    if (timer) clearTimeout(timer)
    res.off('close', onEarlyClose)
    finishRun(run)
    return jsonError(res, status, code, message)
  }

  // ── 4. 发起上游请求 ──
  let upstreamRes: UpstreamResponse
  let adapter: Awaited<ReturnType<typeof upstreamChat>>['adapter']
  try {
    const r = await upstreamChat({
      provider,
      model: parsed.modelId,
      messages: trimmedMessages,
      signal: upstreamAbort.signal,
      maxTokens: parsed.maxTokens,
      temperature: parsed.temperature,
      webSearch: useWebSearch,
    })
    upstreamRes = r.res
    adapter = r.adapter
  } catch (e) {
    if (timedOut) return failBeforeStream(504, 'upstream_timeout', `上游 ${FIRST_EVENT_TIMEOUT_MS / 1000}s 内未响应`)
    if (clientGone) return failBeforeStream(499, 'client_closed', '客户端已断开')
    const msg = e instanceof Error ? e.message : String(e)
    const cause = (e as { cause?: { code?: string; message?: string } }).cause
    const detail = cause ? `${cause.code || ''} ${cause.message || ''}`.trim() : ''
    return failBeforeStream(502, 'upstream_unreachable', `无法连接上游网关 ${provider.baseURL}：${msg}${detail ? `（${detail}）` : ''}`)
  }

  const upstreamBody = upstreamRes.body
  const upstreamHeaders = upstreamRes.headers

  // ── 5. 首字节前失败：HTTP 非 2xx → JSON 错误 ──
  if (!upstreamRes.ok || !upstreamBody) {
    const message = await readUpstreamError(upstreamRes, adapter)
    const { http, code } = mapUpstreamStatus(upstreamRes.status)
    return failBeforeStream(http, code, `上游返回 ${upstreamRes.status}：${message}`)
  }

  // ── 6. 读取上游首块：在返回 200 之前先拿到第一个实质事件 ──
  //    参考 lobehub `awaitFirstResponseChunk`：若首块前流就结束或报错，仍能返回结构化 JSON 错误。
  const upstreamContentType = upstreamHeaders.get('content-type') || ''
  // 常见配置错误：baseURL 填成了网页地址或缺少 /v1，网关会把 HTML 页面以 200 返回
  if (/text\/html/i.test(upstreamContentType)) {
    upstreamBody.cancel().catch(() => {})
    const base = provider.baseURL.trim().replace(/\/+$/, '')
    const hint = provider.protocol === 'openai' && !/\/v\d+$/i.test(base)
      ? `当前网关路径为 ${provider.baseURL}，OpenAI 兼容网关通常需要以 /v1 结尾（例如 ${base}/v1）`
      : `请检查网关路径是否为 API 地址（而不是网页地址），并确认端点路径是否正确`
    return failBeforeStream(
      502,
      'upstream_not_api',
      `网关返回了 HTML 网页而不是 API 响应（HTTP ${upstreamRes.status}，content-type: ${upstreamContentType}）。${hint}`,
    )
  }
  // 不是 SSE 的响应（例如网关忽略 stream:true 直接返回普通 JSON）：整段读下来后包成一条 data 事件
  const isEventStream = /text\/event-stream/i.test(upstreamContentType)
  const reader = upstreamBody.getReader()
  const decoder = new TextDecoder('utf-8')
  const adapterParser = adapter.createEventParser()
  let pending: NormalizedEvent[] = []
  let rawNonSse = ''
  const sse = createSSEParser((ev: SseEvent) => {
    for (const e of adapterParser.push(ev)) pending.push(e)
  })
  /** 非 SSE 响应：读完/收尾时把累积的原文压成单行 data 喂给协议解析器（JSON 里的换行不敏感） */
  const drainNonSse = () => {
    const text = rawNonSse.trim()
    rawNonSse = ''
    if (text) sse.push(`data: ${text.replace(/\r?\n/g, ' ')}\n\n`)
  }

  let serverTtftMs: number | null = null
  let streamHadError = false
  let streamHadDone = false
  /** 记录首个内容事件耗时，并标记流里是否已经出现过 error / done（用于收尾时决定要不要补发） */
  const observe = (events: NormalizedEvent[]) => {
    for (const e of events) {
      if (e.type === 'error') streamHadError = true
      if (e.type === 'done') streamHadDone = true
      if (serverTtftMs == null && (e.type === 'text' || e.type === 'reasoning')) {
        serverTtftMs = Date.now() - requestStarted
      }
      // done 事件统一带上服务端首块耗时（无论它来自解析器的 [DONE] 还是收尾的 finish()）
      if (e.type === 'done' && serverTtftMs != null) e.serverTtftMs = serverTtftMs
    }
  }

  // 读到"第一个内容事件（text/reasoning）"或终态（error/done/usage）之前都先缓冲
  const hasMeaningful = () =>
    pending.some(e => e.type === 'text' || e.type === 'reasoning' || e.type === 'error' || e.type === 'done' || e.type === 'usage')

  const readUpstream = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    const r = await reader.read()
    if (!r.done) {
      const text = decoder.decode(r.value, { stream: true })
      if (text) {
        if (isEventStream) sse.push(text)
        else rawNonSse += text
      }
    }
    return r
  }

  try {
    while (!hasMeaningful()) {
      const r = await readUpstream()
      if (r.done) {
        const tail = decoder.decode()
        if (tail) {
          if (isEventStream) sse.push(tail)
          else rawNonSse += tail
        }
        if (!isEventStream) drainNonSse()
        sse.flush()
        for (const e of adapterParser.finish()) pending.push(e)
        break
      }
    }
  } catch (e) {
    if (timedOut) return failBeforeStream(504, 'upstream_timeout', `上游 ${FIRST_EVENT_TIMEOUT_MS / 1000}s 内未返回内容`)
    if (clientGone) return failBeforeStream(499, 'client_closed', '客户端已断开')
    const msg = e instanceof Error ? e.message : String(e)
    return failBeforeStream(502, 'upstream_stream_error', `读取上游响应失败：${msg}`)
  }
  if (timer) {
    clearTimeout(timer)
    timer = null
  }

  // 首块前就报错：返回 JSON 错误（可重试/可换模型），而不是 200 里塞 error 事件
  const firstError = pending.find(e => e.type === 'error')
  if (firstError && firstError.type === 'error') {
    reader.cancel().catch(() => {})
    return failBeforeStream(502, 'upstream_error', firstError.message)
  }
  // 首块前流就结束了且没有任何内容 → 视为空响应错误
  if (!pending.some(e => e.type === 'text' || e.type === 'reasoning' || e.type === 'usage' || e.type === 'done')) {
    reader.cancel().catch(() => {})
    return failBeforeStream(502, 'upstream_empty', '上游未返回任何内容')
  }

  // ── 7. 成功：写出 SSE 响应 ──
  res.off('close', onEarlyClose)
  console.log(`[chat] ${req.ip || '-'} ${provider.name}/${parsed.modelId} run=${run.id} webSearch=${useWebSearch} first-event=${serverTtftMs ?? '-'}ms -> streaming`)

  res.writeHead(200, {
    ...SSE_HEADERS,
    // 客户端拿到 runId 后可用于续传（Last-Event-ID）与主动停止（/api/chat/abort）
    'x-run-id': run.id,
  })
  // 立刻把响应头发出去（否则 Node 可能攒着不 flush，客户端首包延迟变大）
  res.flushHeaders?.()

  // 首块前缓冲的事件写进 run 缓冲（此时还没有订阅者）
  const head = pending
  pending = []
  observe(head)
  await emitEvents(run, head)

  // 绑定订阅者：从第 1 条开始重放（即刚写入的 head）+ 启动心跳
  const subscriber = createSubscriber(res)
  attachSubscriber(run, 0, subscriber)
  // 客户端断开（网络中断/关闭页面）：进入宽限期，等待带 Last-Event-ID 重连
  const onClose = () => detachSubscriber(run, subscriber)
  res.on('close', onClose)

  const cleanup = () => res.off('close', onClose)

  let finished = false
  try {
    for (;;) {
      if (run.aborted) {
        cleanup()
        finishRun(run)
        return
      }
      const r = await readUpstream()
      if (r.done) {
        const rest = decoder.decode()
        if (rest) {
          if (isEventStream) sse.push(rest)
          else rawNonSse += rest
        }
        if (!isEventStream) drainNonSse()
        sse.flush()
        const left = pending
        pending = []
        if (left.length) {
          observe(left)
          await emitEvents(run, left)
        }

        if (finished) return
        finished = true
        const tail = adapterParser.finish()
        if (streamHadError) {
          // 上游已经用 error 事件结束这次生成：不再补 done，避免客户端把错误流当成正常结束
          const nonDone = tail.filter(e => e.type !== 'done')
          if (nonDone.length) await emitEvents(run, nonDone)
        } else {
          // 上游（例如 OpenAI 的 [DONE]）可能早已在流里给我们发过 done：此时 finish() 返回空数组，
          // 不能再补一个 eof 的 done（否则事件序列里出现两个 done）
          if (!streamHadDone && !tail.some(e => e.type === 'done')) {
            tail.push({ type: 'done', reason: 'eof', serverTtftMs: serverTtftMs ?? undefined })
          }
          for (const e of tail) {
            if (e.type === 'done' && serverTtftMs != null) e.serverTtftMs = serverTtftMs
          }
          if (tail.length) await emitEvents(run, tail)
        }
        cleanup()
        finishRun(run)
        return
      }
      if (pending.length) {
        const batch = pending
        pending = []
        observe(batch)
        await emitEvents(run, batch)
      }
    }
  } catch (e) {
    cleanup()
    if (run.aborted || (e as Error)?.name === 'AbortError') {
      // 用户停止 / 宽限期到期中止上游：收尾但不发 done
      finishRun(run)
      return
    }
    const msg = e instanceof Error ? e.message : String(e)
    // 流中错误：已经返回过 200，只能发 error 事件并保留已收内容
    if (!finished) {
      finished = true
      await emitEvents(run, [{ type: 'error', message: `上游流中断：${msg}` }])
    }
    finishRun(run)
  }
}

/**
 * 续传：客户端带 `resumeRun`（原 runId）+ `Last-Event-ID: <runId>:<seq>` 重连。
 * 服务端不重新请求上游：从 seq 之后重放缓冲事件，之后继续推实时事件。
 */
async function handleResume(req: Request, res: Response): Promise<void> {
  let runId: string
  try {
    runId = resumeSchema.parse(req.body).resumeRun
  } catch {
    return jsonError(res, 400, 'invalid_request', '缺少 resumeRun')
  }
  const run = getRun(runId)
  if (!run) {
    // 不存在（已过期清理/进程重启/runId 错误）
    return jsonError(res, 404, 'run_not_found', '生成已结束或已过期，无法续传，请重新生成')
  }
  const lastEventId = (req.headers['last-event-id'] as string) || ''
  const fromSeq = parseLastEventSeq(run.id, lastEventId)

  res.writeHead(200, { ...SSE_HEADERS, 'x-run-id': run.id, 'x-resumed': '1' })
  res.flushHeaders?.()
  console.log(`[chat] resume run=${run.id} fromSeq=${fromSeq} done=${run.done} buffered=${run.events.length}`)

  const subscriber = createSubscriber(res)
  const onClose = () => detachSubscriber(run, subscriber)
  res.on('close', onClose)
  attachSubscriber(run, fromSeq, subscriber)
  if (run.done) res.off('close', onClose)
}

/** 主动停止：POST /api/chat/abort { runId } → 立即中止上游（不等宽限期） */
export function chatAbortHandler(req: Request, res: Response): void {
  const body = req.body as { runId?: unknown } | undefined
  const runId = typeof body?.runId === 'string' ? body.runId : ''
  if (!runId) return jsonError(res, 400, 'invalid_request', '缺少 runId')
  const ok = abortRun(runId)
  res.json({ ok })
}

// 供测试/文档引用：宽限期常量
export const CHAT_RUN_GRACE_MS = RUN_GRACE_MS
export const CHAT_RUN_TTL_MS = RUN_TTL_MS

// ─────────────────────────── 流式聊天核心 ───────────────────────────
// 流程：POST /api/chat（归一化 SSE）→ ReadableStream 读 → SSE 解析 → 归一化事件
//      → 平滑器按帧写回 Pinia → 落库 / 埋点
//
// 学习点（详见 docs/learning-notes.md）：
//   1. 不用 EventSource：需要 POST、需要自定义请求体、需要精细控制中止
//   2. TextDecoder(stream:true) 处理跨 chunk 的多字节 UTF-8
//   3. 错误分阶段：HTTP 非 2xx（首字节前，可换模型重试）vs 200 后的 error 事件（保留已收内容）
//   4. 流式文本不直接写响应式状态：先进平滑器，按 rAF 合帧后再写
//   5. 取消：AbortController → /api/chat/abort（立即中止上游）或网络断开（服务端给宽限期）
//   6. 健壮性（§12）：
//        - 首字节前失败（429/502/504/网络错误）自动重试 1~2 次，指数退避
//        - 流读中断（网络中断）带 Last-Event-ID 续传：服务端从断点重放，不重新请求上游
//        - 服务端事件带 id: <runId>:<seq>，客户端据此去重与续传

import type {
  Attachment, // 用户消息附件：图片 / 文档
  ChatMessage, // 一条消息（用户或助手）
  GenerationRecord, // 一次生成的埋点记录
  MessageMetrics, // TTFT / 总耗时 / tok/s 等指标
  Usage, // token 用量
  WebSource, // 联网搜索引用来源
} from '@shared/types'
import { useChatStore } from '@/stores/chat' // Pinia：保存消息列表、设置、流式上下文
import { createClientSseParser, decodeNormalizedEvent } from '@/utils/sse-parser' // 解析服务端返回的归一化 SSE
import { createSmoothText } from '@/utils/smooth-text' // 平滑器：字符队列 + rAF，按帧吐出
import { createSentenceSplitter } from '@/utils/sentence-split' // 流式分句，供 TTS 边生成边播
import { computeMetrics } from '@/utils/telemetry' // 计算 TTFT / tok/s
import { useTtsQueue } from '@/composables/useTts' // TTS 播放队列（模块级单例）
import { api } from '@/utils/api' // 极简 fetch 封装

// ── 重试 / 续传策略 ──
/** 首字节前失败的最大重试次数（加上首次共 MAX_PRE_FIRST_RETRIES + 1 次请求） */
const MAX_PRE_FIRST_RETRIES = 2
/** 首字节前重试的退避基数（毫秒）：第 n 次重试等待 BASE * 2^n */
const RETRY_BASE_DELAY_MS = 500
/** 流中断后最大续传次数（避免无限重连） */
const MAX_STREAM_RESUMES = 3
/** 续传前等待（毫秒）：给服务端宽限期一点时间，也避免断线瞬间立刻重连 */
const RESUME_DELAY_MS = 800

/** 哪些 HTTP 状态码值得在首字节前重试：限流、网关错误、超时 */
function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504
}

/** 可取消的 sleep：用户点停止时立即 reject AbortError */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException('Aborted', 'AbortError'))
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

// 模块级自增计数器，配合时间戳 + 随机数生成唯一 id
let idCounter = 0
export function genId(prefix: string): string {
  idCounter++ // 同一毫秒内多次调用也能区分
  // 前缀_时间戳36进制_计数器36进制_4位随机：足够短又不会冲突
  return `${prefix}_${Date.now().toString(36)}_${idCounter.toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

export function useChatStream() {
  // 每次调用拿到的都是同一个 Pinia store 实例
  const store = useChatStore()
  // TTS 队列是模块级单例（同一时间只播一段）
  const tts = useTtsQueue()

  // ───────── 发送一条用户消息并开始生成 ─────────
  async function send(text: string, attachments: Attachment[] = []): Promise<void> {
    // 正在流式输出时不允许并发发送
    if (store.status === 'streaming') return
    // 去掉首尾空白后再判断是否为空
    const trimmed = text.trim()
    if (!trimmed && attachments.length === 0) return

    // 没有当前模型时直接报错（由 ChatInput 的 catch 弹 ElMessage）
    if (!store.activeProvider || !store.activeModel) {
      throw new Error('尚未配置模型：请点击右上角「模型」新增 Provider 与模型')
    }

    // 取当前选中的 provider / model（响应式 computed 读到的快照，后面全程用它）
    const provider = store.activeProvider
    const model = store.activeModel

    // 如果当前是空的新会话，先分配 id 并刷新列表占位
    if (!store.conversationId) {
      store.conversationId = genId('c') // 客户端先生成会话 id，流结束后落库
      store.conversationCreatedAt = Date.now() // 记录创建时间
    }
    // 第一条消息决定会话标题
    const isFirstMessage = store.messages.length === 0

    // 乐观追加的「用户消息」：不等服务端返回就立即展示
    const userMsg: ChatMessage = {
      id: genId('m'),
      role: 'user',
      text: trimmed,
      attachments: attachments.length ? attachments : undefined, // 无附件时不写该字段
      status: 'done',
      createdAt: Date.now(),
    }
    // 先放一个「助手占位消息」：状态 streaming，后续流式内容都 patch 到这条上
    const assistantMsg: ChatMessage = {
      id: genId('m'),
      role: 'assistant',
      text: '',
      status: 'streaming',
      model: model.id,
      providerId: provider.id,
      createdAt: Date.now(),
    }
    // 两条一起进 store（shallowRef 整体替换数组，只触发一次渲染）
    store.appendMessage(userMsg)
    store.appendMessage(assistantMsg)
    // 新会话：用用户输入（或附件名）作为初始标题，最多 30 字
    if (isFirstMessage) {
      store.conversationTitle = (trimmed || attachments[0]?.name || '新对话').slice(0, 30)
    }

    // 进入核心流式流程：传入助手占位 id 与模型信息
    await streamAssistant(assistantMsg.id, provider.id, model.id)
  }

  /** 重新生成：截断最后一条 assistant 消息后重新请求 */
  async function regenerate(): Promise<void> {
    // 流式中不允许重新生成
    if (store.status === 'streaming') return
    const msgs = store.messages
    // 从后往前找最后一条 assistant 消息
    let lastAssistantIdx = -1
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i]!.role === 'assistant') {
        lastAssistantIdx = i
        break
      }
    }
    // 没有助手消息可重生成
    if (lastAssistantIdx === -1) return
    // 同样需要当前模型
    const provider = store.activeProvider
    const model = store.activeModel
    if (!provider || !model) throw new Error('尚未配置模型')

    // 新的助手占位消息（替换旧的）
    const placeholder: ChatMessage = {
      id: genId('m'),
      role: 'assistant',
      text: '',
      status: 'streaming',
      model: model.id,
      providerId: provider.id,
      createdAt: Date.now(),
    }
    // 保留最后一条 assistant 之前的所有消息（截断）
    const next = msgs.slice(0, lastAssistantIdx)
    next.push(placeholder)
    // 直接替换整组消息：删除旧 assistant，加入新占位
    store.loadConversation({
      id: store.conversationId,
      title: store.conversationTitle,
      model: model.id,
      provider: provider.name,
      messages: next,
      createdAt: store.conversationCreatedAt,
      updatedAt: Date.now(),
    })
    // 重新走一遍流式请求
    await streamAssistant(placeholder.id, provider.id, model.id)
  }

  /**
   * 用户点击「停止」：
   *   1. 先通知服务端 /api/chat/abort（带 runId）→ 服务端立即中止上游，不等宽限期；
   *   2. 再 abort 本地 fetch（触发 reader 抛 AbortError，走 finalize('aborted')）；
   *   3. 停掉 TTS。
   */
  function stop(): void {
    const ctx = store.getStreamCtx()
    const runId = ctx?.runId
    if (runId) {
      // fire-and-forget；服务端即使没收到，宽限期到期后也会中止上游
      api.post('/api/chat/abort', { runId }).catch(() => {})
    }
    ctx?.abort.abort()
    // 同步清空 TTS 队列（否则句子还会继续播）
    tts.stop()
  }

  // ───────── 核心流式函数 ─────────
  async function streamAssistant(assistantId: string, providerId: string, modelId: string): Promise<void> {
    // 找到 provider / model 的完整配置（用于埋点里的名字与协议）
    const provider = store.providers.find(p => p.id === providerId)
    const model = provider?.models.find(m => m.id === modelId)

    // 请求历史：到 assistant 占位之前的所有消息（不含当前空的占位）
    const history = store.messages.filter(m => m.id !== assistantId)

    // 每个流一个独立的 AbortController：停止时只中止这一个请求
    const abort = new AbortController()
    // 把流式上下文存进 store（startedAt、firstContentAt、abort、serverTtftMs 都记在这里）
    store.beginStream(assistantId, abort)
    // 非空断言：beginStream 刚创建完，上下文一定存在
    const ctx = store.getStreamCtx()!

    // 读一次设置快照（整个流式过程用同一份设置）
    const settings = store.settings
    const renderMode = settings?.renderMode ?? 'smooth' // raw / smooth 渲染模式
    const ttsSettings = settings?.tts ?? null
    const autoRead = Boolean(ttsSettings?.autoRead) // 是否开启自动朗读
    // 自动朗读时开启一次新的 TTS 会话（返回 generation 句柄）
    const ttsGen = autoRead ? tts.start(assistantId) : 0

    // 文本 & 推理 各自的平滑器
    let textBuf = '' // 累计的正文（非响应式普通变量，平滑器回调里才写入）
    let reasoningBuf = '' // 累计的推理思考内容
    let usage: Usage | undefined // 服务端返回的 token 用量（末尾事件才到）
    const sources: WebSource[] = [] // 联网搜索引用到的来源（增量累积，按 url 去重）
    let streamError: string | null = null // 流中 error 事件携带的错误信息
    let finishReason = '' // done 事件里的结束原因（仅记录）
    let sawDone = false // 是否收到过 done 事件（区分"正常结束"与"流被截断"）
    // 自动朗读时创建分句器；中文用 zh-CN，英文用 en-US
    let ttsSplitter = autoRead
      ? createSentenceSplitter({ locale: /[一-鿿]/.test(history.map(m => m.text).join('')) ? 'zh-CN' : 'en-US' })
      : null

    // 正文平滑器：mode 为 raw 时收到即吐；smooth 时按 rAF 逐字符吐出
    const textSmoother = createSmoothText({
      mode: renderMode,
      minSpeed: 24, // 初始速度 24 字符/秒，积压越多会自动加速
      onTextUpdate: (delta) => {
        textBuf += delta // 记录累计正文
        store.patchMessage(assistantId, { text: textBuf }) // 浅拷贝替换这条消息，触发消息内容组件重渲染
      },
    })
    // 推理内容平滑器（和正文分开管理，互不干扰）
    const reasoningSmoother = createSmoothText({
      mode: renderMode,
      minSpeed: 24,
      onTextUpdate: (delta) => {
        reasoningBuf += delta
        store.patchMessage(assistantId, { reasoning: reasoningBuf })
      },
    })

    // 结束收尾：所有路径（done / aborted / error）最后都走这里
    const finalize = async (status: ChatMessage['status'], error?: string) => {
      // 把平滑器队列里剩下的字符立即吐出（否则被截断会丢字）
      textSmoother.flush()
      reasoningSmoother.flush()
      // 自动朗读：把分句器残留的最后一句也送去合成并收尾
      if (ttsSplitter) {
        for (const s of ttsSplitter.flush()) tts.enqueue(s, ttsSettings, ttsGen)
        ttsSplitter.reset()
        // 出错时停止朗读；正常/中止时结束会话并复位状态
        if (status === 'error') tts.stop()
        else tts.finish(ttsGen)
      }
      // 结束时间（performance.now 与 startedAt 同一时钟）
      const endedAt = performance.now()
      // 计算 TTFT、总耗时、生成耗时、tok/s
      const metrics: MessageMetrics = computeMetrics({
        startedAt: ctx.startedAt,
        firstContentAt: ctx.firstContentAt, // 首个内容事件到达的时刻
        endedAt,
        usage,
        text: textBuf, // 无 usage 时按字符估算 token
      })
      // 服务端观测到的上游首块耗时（用于前后端对照）
      if (ctx.serverTtftMs != null) metrics.serverTtftMs = ctx.serverTtftMs
      // 兜底：流正常结束却没有任何正文/推理内容（且不是用户主动停止），视为异常，避免显示一个空白的"成功"气泡
      if (status === 'done' && !textBuf && !reasoningBuf) {
        status = 'error'
        error = error || '上游没有返回任何内容（可能网关返回了空响应或未按流式协议输出）'
      }
      // 把最终状态、内容、错误、用量、指标写回这条消息
      store.patchMessage(assistantId, {
        text: textBuf,
        reasoning: reasoningBuf || undefined,
        sources: sources.length ? sources : undefined,
        status,
        error,
        usage,
        metrics,
      })
      // 清除流式上下文（store.status 回到 idle，并清空 streamingMessageId）
      store.clearStreamCtx()

      // 落库（失败不影响 UI）
      await store.persistConversation()
      // 刷新侧边栏会话列表（标题/条数/时间）
      store.refreshConversationList()

      // 埋点：不阻塞、失败忽略
      const rec: GenerationRecord = {
        id: genId('g'),
        conversationId: store.conversationId || undefined,
        messageId: assistantId,
        providerId,
        providerName: provider?.name ?? providerId,
        protocol: provider?.protocol ?? 'openai',
        model: modelId,
        // 把消息状态映射为埋点状态：done / aborted / error
        status: status === 'done' ? 'done' : status === 'aborted' ? 'aborted' : 'error',
        ttftMs: metrics.ttftMs ?? null,
        totalMs: metrics.totalMs ?? null,
        genMs: metrics.genMs ?? null,
        promptTokens: usage?.promptTokens ?? null,
        completionTokens: usage?.completionTokens ?? null,
        tokensPerSec: metrics.tokensPerSec ?? null,
        estimated: metrics.estimated ?? false, // 无 usage 时 tok/s 标记为估算
        error: error ?? null,
        serverTtftMs: ctx.serverTtftMs ?? null,
        createdAt: Date.now(),
      }
      // fire-and-forget：不等埋点结果，也不让它影响主流程
      api.post('/api/telemetry/generation', rec).catch(() => {})
    }

    // ── 请求体（首次请求与"首字节前重试"复用同一份） ──
    // 联网搜索开关来自设置（会话级）；模型是否具备 webSearch 能力由服务端校验
    const webSearch = Boolean(store.settings?.webSearch)
    const requestBody = {
      providerId,
      modelId,
      webSearch,
      messages: history.map(m => ({
        role: m.role,
        text: m.text,
        reasoning: m.reasoning, // 回传思考内容（部分网关要求历史里带 reasoning_content）
        attachments: m.attachments,
      })),
    }

    // ── 首次请求 + 首字节前失败自动重试 ──
    // 只对"还没返回 200"的失败重试（网络错误 / 429 / 502 / 503 / 504）：
    // 此时没有任何内容产生，重试是安全的；一旦收到 200 进入流阶段，就不再整体重试（由下面的断点续传负责）。
    let res: Response | null = null
    let preFirstError = ''
    for (let attempt = 0; attempt <= MAX_PRE_FIRST_RETRIES; attempt++) {
      if (attempt > 0) {
        // 指数退避：500ms、1000ms…；期间用户可能点停止（sleep 会抛 AbortError）
        try {
          await sleep(RETRY_BASE_DELAY_MS * 2 ** (attempt - 1), abort.signal)
        } catch {
          await finalize('aborted')
          return
        }
      }
      try {
        res = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          // 只传 providerId/modelId，Key 与网关地址只在服务端
          body: JSON.stringify(requestBody),
          signal: abort.signal, // 停止时通过它中止本次 fetch
        })
      } catch (e) {
        // 用户点击停止：fetch 抛出 AbortError —— 绝不重试
        if ((e as Error).name === 'AbortError') {
          await finalize('aborted')
          return
        }
        // 网络错误（连接失败、DNS 等）：有剩余次数就重试，否则报错
        preFirstError = `请求失败：${(e as Error).message}`
        res = null
        continue
      }

      // 收到响应了：服务端加了 x-run-id（成功时必有）
      const runId = res.headers.get('x-run-id') || undefined
      if (runId) {
        store.setRunId(runId)
        // 初始化续传锚点：收到任何事件之前先记成 `<runId>:0`，这样即使首事件前就断线也能从头发送续传
        if (!ctx.lastEventId) store.setLastEventId(`${runId}:0`, 0)
      }

      if (res.ok) break // 200 → 进入流阶段

      // ── 阶段一：首字节前失败（HTTP 非 2xx）→ 读 JSON 错误信息 ──
      let message = `请求失败（HTTP ${res.status}）`
      try {
        const j = (await res.json()) as { error?: { message?: string } }
        if (j.error?.message) message = j.error.message
      } catch {
        // ignore：响应体不是 JSON 时保留默认文案
      }
      if (isRetryableStatus(res.status) && attempt < MAX_PRE_FIRST_RETRIES) {
        // 可重试：记下最后一次错误信息，继续下一轮
        preFirstError = message
        res = null
        continue
      }
      // 不可重试（400/401/404 等）或重试次数用尽 → 直接报错
      await finalize('error', message)
      return
    }
    if (!res) {
      // 重试次数用尽后仍是网络错误
      await finalize('error', preFirstError || '请求失败')
      return
    }
    if (!res.body) {
      await finalize('error', '响应没有可读流')
      return
    }

    // ── 阶段二：读流（可能经历多次"流中断 → 续传"） ──
    // 计数器：续传次数；超过 MAX_STREAM_RESUMES 就放弃并保留已收内容
    let resumeCount = 0

    // 处理一条 SSE 事件（首次读取与续传读取共用）
    const handleEvent = (raw: { event: string; data: string; id?: string }) => {
      // 解析事件 id：`<runId>:<seq>`。续传时服务端会从 lastSeq 之后重放，这里再用 seq 去重兜底
      if (raw.id) {
        const sep = raw.id.lastIndexOf(':')
        const seq = sep >= 0 ? Number(raw.id.slice(sep + 1)) : NaN
        if (Number.isFinite(seq)) {
          // 已经处理过的事件（续传重放可能包含重复）直接跳过
          if (ctx.lastSeq != null && seq <= ctx.lastSeq) return
          store.setLastEventId(raw.id, seq)
        }
      }
      // 把 SSE 消息解码为归一化事件（text / reasoning / usage / done / error）
      const ev = decodeNormalizedEvent(raw)
      if (!ev) return // 解码失败忽略
      switch (ev.type) {
        case 'text': {
          // 首个内容事件：记录 TTFT 起点（只有第一次生效）
          store.markFirstContent()
          // 正文增量推进平滑器（不直接写 store，等平滑器按帧回调）
          textSmoother.push(ev.delta)
          // 自动朗读：把增量喂给分句器，凑齐一句就送去合成
          if (ttsSplitter) {
            for (const s of ttsSplitter.push(ev.delta)) tts.enqueue(s, ttsSettings, ttsGen)
          }
          break
        }
        case 'reasoning': {
          // 思考过程也算"首个内容"（TTFT 以先到的为准）
          store.markFirstContent()
          reasoningSmoother.push(ev.delta)
          break
        }
        case 'usage': {
          // token 用量：记录并立即展示
          usage = ev.usage
          store.patchMessage(assistantId, { usage: ev.usage })
          break
        }
        case 'sources': {
          // 联网搜索引用到的来源：按 url 去重后累积，立即展示
          for (const src of ev.sources) {
            if (src?.url && !sources.some(x => x.url === src.url)) sources.push(src)
          }
          if (sources.length) store.patchMessage(assistantId, { sources: sources.slice() })
          break
        }
        case 'done': {
          // 结束原因先存着；服务端首字耗时用于对照
          finishReason = ev.reason
          sawDone = true
          if (ev.serverTtftMs != null) store.setServerTtft(ev.serverTtftMs)
          break
        }
        case 'error': {
          // 流中错误：先记下来，等流读完后统一收尾（保留已收内容）
          streamError = ev.message
          break
        }
      }
    }

    /**
     * 读一个响应体直到结束；返回 'eof' 表示流正常结束，抛错表示网络中断/被中止。
     * 每次（重）连都新建一个解析器与 TextDecoder：续传的响应是新的字节流，不能复用旧的残余缓冲。
     */
    const pumpStream = async (response: Response) => {
      const reader = response.body!.getReader()
      // 必须用 stream:true：一个汉字的 3 字节可能被拆在两个 chunk 里
      const decoder = new TextDecoder('utf-8')
      const parser = createClientSseParser(handleEvent)
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          // stream:true：跨块的 UTF-8 字节留到下一次再解
          parser.push(decoder.decode(value, { stream: true }))
        }
        // 流结束：把解码器内部剩余的字节冲出来，再 flush SSE 解析器里残余的事件
        parser.push(decoder.decode())
        parser.flush()
      } finally {
        try {
          reader.releaseLock()
        } catch {
          // ignore
        }
      }
    }

    // 首次读流
    try {
      await pumpStream(res)
    } catch (e) {
      // 读流时被中止（用户点了停止）
      if ((e as Error).name === 'AbortError' || abort.signal.aborted) {
        // 用户点击停止：保留已生成的部分内容
        await finalize('aborted')
        return
      }
      // 走到下面是网络中断：交由下面的续传循环处理
      // （把错误带到循环里；若没有 lastEventId 可续传则最终报错）
      if (!ctx.lastEventId || !ctx.runId) {
        await finalize('error', `读取流时网络中断：${(e as Error).message}`)
        return
      }
    }

    // ── 流中断 → 带 Last-Event-ID 续传（最多 MAX_STREAM_RESUMES 次） ──
    // 什么时候需要续传：没有收到 done、没有 streamError、不是用户停止、且还没读到过 done。
    // 注意：正常结束的服务端一定发 done（finishRun 补发 eof），所以"流结束但没有 done"= 连接被截断。
    while (!sawDone && !streamError && !abort.signal.aborted && ctx.runId && ctx.lastEventId && resumeCount < MAX_STREAM_RESUMES) {
      resumeCount++
      try {
        // 稍等再重连：给服务端宽限期一点时间，也避免断线瞬间立刻重连
        await sleep(RESUME_DELAY_MS * resumeCount, abort.signal)
        const resumeRes = await fetch('/api/chat', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            // 续传的关键：告诉服务端我最后收到的事件 id
            'last-event-id': ctx.lastEventId,
          },
          // resumeRun 让服务端知道是哪一次生成；不需要重新发 messages
          body: JSON.stringify({ resumeRun: ctx.runId }),
          signal: abort.signal,
        })
        if (!resumeRes.ok || !resumeRes.body) {
          // 404 run_not_found：服务端已清理（过期/重启），无法续传 → 停止尝试
          // 其他错误（网络/5xx）也先退出，由下方判定是否报错
          const status = resumeRes.status
          if (status === 404) break
          continue
        }
        // 续传成功：服务端从 lastSeq 之后重放 + 接着推实时事件
        await pumpStream(resumeRes)
      } catch (e) {
        if ((e as Error).name === 'AbortError' || abort.signal.aborted) {
          await finalize('aborted')
          return
        }
        // 续传过程中又断了：继续下一轮循环（直到次数用尽）
      }
    }

    // 阶段三：流中错误（已 200）→ 保留已收内容并标记 error
    if (streamError) {
      await finalize('error', streamError)
      return
    }
    // 兜底：abort 的标志已置位（例如 abort 发生在最后一帧之后）
    if (abort.signal.aborted) {
      await finalize('aborted')
      return
    }
    // 没收到 done 也没收到 error：连接被截断且续传次数用尽/无法续传
    if (!sawDone) {
      await finalize('error', `连接中断且无法续传（已保留收到的内容；已重试 ${resumeCount} 次）`)
      return
    }
    // 目前 finishReason 只用于调试；保留占位避免未使用变量告警
    void finishReason
    // 一切正常：收尾为 done
    await finalize('done')
  }

  // 对外暴露：发送 / 停止 / 重新生成
  return { send, stop, regenerate }
}

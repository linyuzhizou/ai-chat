import { Router } from 'express'
import multer from 'multer'
import { z } from 'zod'
import {
  deleteConversation,
  deleteProvider,
  getConversation,
  getOverview,
  getProvider,
  getSettings,
  insertGeneration,
  insertProvider,
  listConversations,
  listGenerations,
  listProviders,
  saveSettings,
  toProviderPublic,
  updateProvider,
  upsertConversation,
} from '../db'
import { cleanModels, providerInputSchema } from '../lib/validation'
import { HttpError, errorMiddleware, parseBody, sendError } from '../lib/http'
import {
  clearAdminCookie,
  isAdminAuthed,
  isAdminPasswordConfigured,
  requireAdmin,
  setAdminCookie,
  verifyAdminPassword,
} from '../lib/admin-auth'
import { chatAbortHandler, chatHandler } from '../lib/chat'
import { getAdapter } from '../../shared/protocols'
import {
  readUpstreamError,
  ttsRequestSchema,
  upstreamStt,
  upstreamTts,
} from '../lib/upstream'
import type { Conversation, GenerationRecord } from '../../shared/types'

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
})

const MAX_TEXT_CHARS = 60_000
const MAX_PDF_PAGES = 50

export function apiRouter(): Router {
  const api = Router()

  // ─────────────── health ───────────────
  api.get('/health', (_req, res) => {
    res.json({ ok: true })
  })

  // ─────────────── providers ───────────────
  api.get('/providers', (_req, res) => {
    res.json(listProviders().map(toProviderPublic))
  })

  api.post('/providers', (req, res) => {
    const body = parseBody(req, providerInputSchema)
    const now = Date.now()
    const id = `p_${crypto.randomUUID().slice(0, 8)}`
    const provider = {
      id,
      ...body,
      models: cleanModels(body.models),
      createdAt: now,
      updatedAt: now,
    }
    insertProvider(provider)

    // 还没有当前模型时，自动选中新建的 provider + 首个模型
    const settings = getSettings()
    if (!settings.activeProviderId) {
      saveSettings({ activeProviderId: id, activeModelId: provider.models[0]?.id ?? '' })
    }
    res.json(toProviderPublic(provider))
  })

  api.put('/providers/:id', (req, res) => {
    const existing = getProvider(req.params.id)
    if (!existing) throw new HttpError(404, 'Provider 不存在')
    const body = parseBody(req, providerInputSchema)
    const updated = {
      ...existing,
      name: body.name,
      protocol: body.protocol,
      baseURL: body.baseURL,
      // 留空 = 保留原 Key（编辑配置不会清空 Key）
      apiKey: body.apiKey || existing.apiKey,
      models: cleanModels(body.models),
      updatedAt: Date.now(),
    }
    updateProvider(updated)
    res.json(toProviderPublic(updated))
  })

  api.delete('/providers/:id', (req, res) => {
    const existing = getProvider(req.params.id)
    if (!existing) throw new HttpError(404, 'Provider 不存在')
    deleteProvider(req.params.id)

    // 清理引用了它的 settings
    const s = getSettings()
    const patch: Record<string, unknown> = {}
    if (s.activeProviderId === req.params.id) {
      patch.activeProviderId = ''
      patch.activeModelId = ''
    }
    if (s.stt.providerId === req.params.id) patch.stt = { ...s.stt, providerId: '' }
    if (s.tts.providerId === req.params.id) patch.tts = { ...s.tts, providerId: '' }
    if (Object.keys(patch).length) saveSettings(patch as Parameters<typeof saveSettings>[0])
    res.json({ ok: true })
  })

  /** 连通性测试：从 DB 取 Key，服务端代发一次轻量请求 */
  api.post('/providers/:id/test', async (req, res) => {
    const provider = getProvider(req.params.id)
    if (!provider) throw new HttpError(404, 'Provider 不存在')

    const adapter = getAdapter(provider.protocol)
    const auth = { baseURL: provider.baseURL, apiKey: provider.apiKey }
    const started = Date.now()
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 20_000)

    try {
      let reqSpec: { url: string; headers: Record<string, string>; body?: BodyInit | string }
      if (provider.protocol === 'openai' && adapter.modelsRequest) {
        reqSpec = adapter.modelsRequest(auth) as typeof reqSpec
      } else {
        // Anthropic 等没有模型列表接口：发一个极小请求验证 Key 和网关
        const model = provider.models[0]?.id || 'claude-3-5-haiku-latest'
        reqSpec = adapter.chatRequest(auth, model, [{ role: 'user', text: 'ping' }], { maxTokens: 1 }) as typeof reqSpec
      }

      const r = await fetch(reqSpec.url, {
        method: reqSpec.body ? 'POST' : 'GET',
        headers: reqSpec.headers,
        body: reqSpec.body,
        signal: controller.signal,
      })
      const text = await r.text()
      const latencyMs = Date.now() - started
      const contentType = r.headers.get('content-type') || ''

      if (!r.ok) {
        res.json({ ok: false, latencyMs, error: `${r.status} ${adapter.parseError(r.status, text)}` })
        return
      }
      // 网关把 HTML 网页以 200 返回：通常是 baseURL 少了 /v1 或填成了网页地址
      if (/text\/html/i.test(contentType) || /^\s*<(!doctype|html)/i.test(text)) {
        const base = provider.baseURL.trim().replace(/\/+$/, '')
        const hint = provider.protocol === 'openai' && !/\/v\d+$/i.test(base)
          ? `网关路径可能缺少 /v1（试试 ${base}/v1）`
          : '请检查网关路径是否为 API 地址（而不是网页地址）'
        res.json({ ok: false, latencyMs, error: `网关返回了 HTML 网页而不是 API 响应（HTTP ${r.status}）。${hint}` })
        return
      }

      let models: string[] | undefined
      if (provider.protocol === 'openai' && adapter.parseModels) {
        try {
          models = adapter.parseModels(JSON.parse(text))
        } catch {
          models = undefined
        }
      }
      res.json({ ok: true, latencyMs, models })
    } catch (e) {
      const msg = e instanceof Error ? (e.name === 'AbortError' ? '请求超时（20s）' : e.message) : String(e)
      res.json({ ok: false, latencyMs: Date.now() - started, error: msg })
    } finally {
      clearTimeout(timeout)
    }
  })

  // ─────────────── settings ───────────────
  api.get('/settings', (_req, res) => {
    res.json(getSettings())
  })

  const settingsPatchSchema = z.object({
    activeProviderId: z.string().optional(),
    activeModelId: z.string().optional(),
    renderMode: z.enum(['raw', 'smooth']).optional(),
    webSearch: z.boolean().optional(),
    stt: z
      .object({
        providerId: z.string().optional(),
        model: z.string().optional(),
        language: z.string().optional(),
      })
      .optional(),
    tts: z
      .object({
        providerId: z.string().optional(),
        model: z.string().optional(),
        voice: z.string().optional(),
        autoRead: z.boolean().optional(),
      })
      .optional(),
  })

  api.put('/settings', (req, res) => {
    const patch = parseBody(req, settingsPatchSchema)
    res.json(saveSettings(patch as Parameters<typeof saveSettings>[0]))
  })

  // ─────────────── conversations ───────────────
  api.get('/conversations', (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : ''
    res.json(listConversations(q))
  })

  api.get('/conversations/:id', (req, res) => {
    const conv = getConversation(req.params.id)
    if (!conv) throw new HttpError(404, '会话不存在')
    res.json(conv)
  })

  const messageSchema = z.object({
    id: z.string().min(1),
    role: z.enum(['user', 'assistant']),
    text: z.string().default(''),
    reasoning: z.string().optional(),
    attachments: z.array(z.any()).optional(),
    sources: z.array(z.any()).optional(),
    status: z.enum(['done', 'streaming', 'aborted', 'error', 'interrupted']),
    error: z.string().optional(),
    model: z.string().optional(),
    providerId: z.string().optional(),
    usage: z.any().optional(),
    metrics: z.any().optional(),
    createdAt: z.number(),
  })
  const conversationSchema = z.object({
    id: z.string().min(1),
    title: z.string().default(''),
    model: z.string().default(''),
    provider: z.string().default(''),
    messages: z.array(messageSchema),
    createdAt: z.number().optional(),
    updatedAt: z.number().optional(),
  })

  api.put('/conversations/:id', (req, res) => {
    const body = parseBody(req, conversationSchema)
    if (body.id !== req.params.id) throw new HttpError(400, '会话 id 不一致')
    const now = Date.now()
    const saved = upsertConversation({
      ...body,
      createdAt: body.createdAt ?? now,
      updatedAt: body.updatedAt ?? now,
    } as Conversation)
    res.json({ id: saved.id, title: saved.title, updatedAt: saved.updatedAt })
  })

  api.delete('/conversations/:id', (req, res) => {
    deleteConversation(req.params.id)
    res.json({ ok: true })
  })

  // ─────────────── telemetry ───────────────
  const generationSchema = z.object({
    id: z.string().min(1),
    conversationId: z.string().optional(),
    messageId: z.string().optional(),
    providerId: z.string().min(1),
    providerName: z.string().min(1),
    protocol: z.enum(['openai', 'anthropic']),
    model: z.string().min(1),
    status: z.enum(['done', 'aborted', 'error']),
    ttftMs: z.number().nullable().optional(),
    totalMs: z.number().nullable().optional(),
    genMs: z.number().nullable().optional(),
    promptTokens: z.number().nullable().optional(),
    completionTokens: z.number().nullable().optional(),
    tokensPerSec: z.number().nullable().optional(),
    estimated: z.boolean().optional(),
    error: z.string().nullable().optional(),
    serverTtftMs: z.number().nullable().optional(),
    createdAt: z.number(),
  })

  api.post('/telemetry/generation', (req, res) => {
    const body = parseBody(req, generationSchema)
    insertGeneration(body as GenerationRecord)
    res.json({ ok: true })
  })

  // ─────────────── chat（核心流式代理） ───────────────
  api.post('/chat', chatHandler)
  // 主动停止：立即中止上游（与"网络断开→宽限期"区分开）
  api.post('/chat/abort', chatAbortHandler)

  // ─────────────── audio：STT / TTS ───────────────
  api.post('/audio/speech', async (req, res) => {
    const body = parseBody(req, ttsRequestSchema)
    // providerId 留空 → 复用当前对话的 Provider
    const providerId = body.providerId || getSettings().activeProviderId
    if (!providerId) return sendError(res, 400, '未选择 TTS Provider', 'provider_not_found')
    const provider = getProvider(providerId)
    if (!provider) return sendError(res, 400, 'TTS Provider 不存在', 'provider_not_found')

    const controller = new AbortController()
    const onClose = () => {
      if (!res.writableEnded) controller.abort()
    }
    res.on('close', onClose)

    try {
      const { res: upstream, adapter } = await upstreamTts({
        provider,
        tts: { model: body.model, voice: body.voice, input: body.input, format: body.format || 'mp3' },
        signal: controller.signal,
      })
      if (!upstream.ok || !upstream.body) {
        res.off('close', onClose)
        const message = await readUpstreamError(upstream, adapter)
        return sendError(res, 502, `TTS 上游返回 ${upstream.status}：${message}`, 'upstream_error')
      }
      // 流式透传：不缓冲全量（pipe 自带背压）
      res.writeHead(200, {
        'content-type': upstream.headers.get('content-type') || 'audio/mpeg',
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
      })
      const { Readable } = await import('node:stream')
      Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream<Uint8Array>).pipe(res)
      res.on('finish', () => res.off('close', onClose))
    } catch (e) {
      res.off('close', onClose)
      if ((e as { statusCode?: number }).statusCode) {
        const err = e as { statusCode: number; code?: string; message: string }
        return sendError(res, err.statusCode, err.message, err.code || 'tts_error')
      }
      const msg = e instanceof Error ? e.message : String(e)
      if (controller.signal.aborted) return sendError(res, 499, '客户端已断开', 'client_closed')
      return sendError(res, 502, `无法连接 TTS 上游：${msg}`, 'upstream_unreachable')
    }
  })

  api.post('/audio/transcriptions', upload.single('file'), async (req, res) => {
    const file = req.file
    if (!file) return sendError(res, 400, '缺少 file 字段（录音文件）', 'invalid_request')
    const fields = req.body as Record<string, string>
    const model = fields.model || getSettings().stt.model
    if (!model) return sendError(res, 400, '未配置 STT 模型', 'invalid_request')
    const providerId = fields.providerId || getSettings().stt.providerId || getSettings().activeProviderId
    if (!providerId) return sendError(res, 400, '未配置 STT Provider', 'provider_not_found')
    const provider = getProvider(providerId)
    if (!provider) return sendError(res, 400, 'STT Provider 不存在', 'provider_not_found')

    const filename = file.originalname || 'audio.webm'
    const audio = new Blob([new Uint8Array(file.buffer)], { type: file.mimetype || 'application/octet-stream' })

    const controller = new AbortController()
    const onClose = () => {
      if (!res.writableEnded) controller.abort()
    }
    res.on('close', onClose)

    try {
      const { res: upstream, adapter } = await upstreamStt({
        provider,
        model,
        audio,
        filename,
        language: fields.language || getSettings().stt.language || undefined,
        signal: controller.signal,
      })
      if (!upstream.ok) {
        const message = await readUpstreamError(upstream, adapter)
        return sendError(res, 502, `STT 上游返回 ${upstream.status}：${message}`, 'upstream_error')
      }
      const json = (await upstream.json()) as { text?: string }
      res.json({ text: json.text ?? '' })
    } catch (e) {
      if ((e as { statusCode?: number }).statusCode) {
        const err = e as { statusCode: number; code?: string; message: string }
        return sendError(res, err.statusCode, err.message, err.code || 'stt_error')
      }
      const msg = e instanceof Error ? e.message : String(e)
      if (controller.signal.aborted) return sendError(res, 499, '客户端已断开', 'client_closed')
      return sendError(res, 502, `无法连接 STT 上游：${msg}`, 'upstream_unreachable')
    } finally {
      res.off('close', onClose)
    }
  })

  // ─────────────── files：文档解析 ───────────────
  api.post('/files/parse', upload.single('file'), async (req, res) => {
    const file = req.file
    if (!file) return sendError(res, 400, '缺少 file 字段', 'invalid_request')

    const name = file.originalname || 'file'
    const ext = name.toLowerCase().split('.').pop() || ''
    let text = ''
    let pages: number | undefined

    try {
      if (ext === 'pdf') {
        const { extractText, getDocumentProxy } = await import('unpdf')
        const pdf = await getDocumentProxy(new Uint8Array(file.buffer))
        const totalPages = pdf.numPages
        if (totalPages > MAX_PDF_PAGES) {
          const r = await extractText(pdf, { mergePages: false })
          const texts = Array.isArray(r.text) ? r.text.slice(0, MAX_PDF_PAGES) : [r.text]
          text = texts.join('\n\n')
        } else {
          const r = await extractText(pdf, { mergePages: true })
          text = Array.isArray(r.text) ? r.text.join('\n\n') : r.text
        }
        pages = totalPages
      } else if (ext === 'docx') {
        const mammoth = (await import('mammoth')).default
        const r = await mammoth.extractRawText({ buffer: file.buffer })
        text = r.value
      } else if (['txt', 'md', 'markdown', 'csv', 'json', 'log'].includes(ext)) {
        const decoded = file.buffer.toString('utf8')
        const bad = (decoded.match(/�/g) || []).length
        if (decoded.length > 0 && bad / decoded.length > 0.02) {
          throw new HttpError(415, '文本文件似乎不是 UTF-8 编码，请转换后重试')
        }
        text = decoded
      } else {
        throw new HttpError(415, `暂不支持的文件类型：.${ext}（支持 pdf、docx、txt、md、csv、json）`)
      }
    } catch (e) {
      if (e instanceof HttpError) throw e
      const msg = e instanceof Error ? e.message : String(e)
      throw new HttpError(422, `解析失败：${msg}`)
    }

    text = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
    let truncated = false
    if (text.length > MAX_TEXT_CHARS) {
      text = `${text.slice(0, MAX_TEXT_CHARS)}\n…（内容过长，已截断）`
      truncated = true
    }
    res.json({ name, text, pages, truncated })
  })

  // ─────────────── admin ───────────────
  const admin = Router()
  admin.use(requireAdmin)

  admin.post('/login', (req, res) => {
    const body = parseBody(req, z.object({ password: z.string().default('') }))
    if (!verifyAdminPassword(body.password)) {
      res.status(401).json({ ok: false, message: '密码错误' })
      return
    }
    setAdminCookie(res)
    res.json({ ok: true })
  })
  admin.post('/logout', (_req, res) => {
    clearAdminCookie(res)
    res.json({ ok: true })
  })
  admin.get('/session', (req, res) => {
    res.json({ authed: isAdminAuthed(req), passwordConfigured: isAdminPasswordConfigured() })
  })
  admin.get('/overview', (_req, res) => {
    res.json(getOverview())
  })
  admin.get('/generations', (req, res) => {
    const num = (v: unknown, d: number) => {
      const n = Number(v)
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : d
    }
    res.json(
      listGenerations({
        page: num(req.query.page, 1),
        pageSize: num(req.query.pageSize, 20),
        status: typeof req.query.status === 'string' && req.query.status ? req.query.status : undefined,
        providerId: typeof req.query.providerId === 'string' && req.query.providerId ? req.query.providerId : undefined,
        model: typeof req.query.model === 'string' && req.query.model ? req.query.model : undefined,
      }),
    )
  })
  admin.get('/conversations', (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : ''
    res.json(listConversations(q))
  })
  admin.get('/conversations/:id', (req, res) => {
    const conv = getConversation(req.params.id)
    if (!conv) throw new HttpError(404, '会话不存在')
    res.json(conv)
  })
  admin.delete('/conversations/:id', (req, res) => {
    deleteConversation(req.params.id)
    res.json({ ok: true })
  })

  api.use('/admin', admin)

  // 统一错误处理（放在最后）
  api.use(errorMiddleware)

  return api
}


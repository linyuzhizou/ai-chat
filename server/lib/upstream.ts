import { z } from 'zod'
import { getAdapter } from '../../shared/protocols'
import type { ChatMessageInput, TtsOptions } from '../../shared/protocols/types'
import type { ProviderConfig } from '../../shared/types'
import { getProvider } from '../db'

/** 构造出站请求的公共校验：URL 只允许 http/https */
export function assertSafeUrl(url: string): URL {
  const u = new URL(url)
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`不支持的协议: ${u.protocol}`)
  }
  return u
}

/** 取 provider + adapter，找不到时抛出带 HTTP 状态的错误 */
export function resolveProvider(providerId: string): ProviderConfig {
  const provider = getProvider(providerId)
  if (!provider) {
    throw Object.assign(new Error('Provider 不存在，请在设置中配置模型'), { statusCode: 400, code: 'provider_not_found' })
  }
  return provider
}

/**
 * 发起上游 chat 请求（流式）。调用方负责传入 signal 以支持取消传递。
 * 返回原始的 fetch Response；调用者检查 ok 与否。
 */
export async function upstreamChat(opts: {
  provider: ProviderConfig
  model: string
  messages: ChatMessageInput[]
  signal: AbortSignal
  maxTokens?: number
  temperature?: number
  /** 是否启用联网搜索（已由调用方结合模型能力与会话开关判定） */
  webSearch?: boolean
}): Promise<{ res: Response; adapter: ReturnType<typeof getAdapter> }> {
  const adapter = getAdapter(opts.provider.protocol)
  const req = adapter.chatRequest(
    { baseURL: opts.provider.baseURL, apiKey: opts.provider.apiKey },
    opts.model,
    opts.messages,
    { maxTokens: opts.maxTokens, temperature: opts.temperature, webSearch: opts.webSearch },
  )
  assertSafeUrl(req.url)
  const res = await fetch(req.url, {
    method: 'POST',
    headers: req.headers as Record<string, string>,
    body: req.body,
    signal: opts.signal,
  })
  return { res, adapter }
}

export async function upstreamTts(opts: {
  provider: ProviderConfig
  tts: TtsOptions
  signal: AbortSignal
}): Promise<{ res: Response; adapter: ReturnType<typeof getAdapter> }> {
  const adapter = getAdapter(opts.provider.protocol)
  if (!adapter.ttsRequest) {
    throw Object.assign(new Error(`${opts.provider.name}（${opts.provider.protocol}）不支持 TTS`), {
      statusCode: 400,
      code: 'tts_unsupported',
    })
  }
  const req = adapter.ttsRequest({ baseURL: opts.provider.baseURL, apiKey: opts.provider.apiKey }, opts.tts)
  assertSafeUrl(req.url)
  const res = await fetch(req.url, {
    method: 'POST',
    headers: req.headers as Record<string, string>,
    body: req.body,
    signal: opts.signal,
  })
  return { res, adapter }
}

export async function upstreamStt(opts: {
  provider: ProviderConfig
  model: string
  audio: Blob
  filename: string
  language?: string
  signal: AbortSignal
}): Promise<{ res: Response; adapter: ReturnType<typeof getAdapter> }> {
  const adapter = getAdapter(opts.provider.protocol)
  if (!adapter.sttRequest) {
    throw Object.assign(new Error(`${opts.provider.name}（${opts.provider.protocol}）不支持 STT`), {
      statusCode: 400,
      code: 'stt_unsupported',
    })
  }
  const req = await adapter.sttRequest(
    { baseURL: opts.provider.baseURL, apiKey: opts.provider.apiKey },
    opts.model,
    opts.audio,
    opts.filename,
    opts.language,
  )
  assertSafeUrl(req.url)
  const res = await fetch(req.url, {
    method: 'POST',
    headers: req.headers as Record<string, string>,
    body: req.body,
    signal: opts.signal,
  })
  return { res, adapter }
}

/** 读取有限长度的错误体并解析出可读消息 */
export async function readUpstreamError(res: Response, adapter: { parseError: (s: number, t: string) => string }): Promise<string> {
  let text = ''
  try {
    text = (await res.text()).slice(0, 2000)
  } catch {
    // ignore
  }
  return adapter.parseError(res.status, text)
}

export const ttsRequestSchema = z.object({
  providerId: z.string().optional(),
  model: z.string().min(1),
  voice: z.string().min(1),
  input: z.string().min(1),
  format: z.string().optional(),
})

export const sttFieldsSchema = z.object({
  providerId: z.string().optional(),
  model: z.string().min(1),
  language: z.string().optional(),
})

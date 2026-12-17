// ─────────────────────────── 指标计算 ───────────────────────────

import type { MessageMetrics, Usage } from '@shared/types'

export interface TelemetryInput {
  /** 请求发出时刻（performance.now 或 Date.now，同一时钟即可） */
  startedAt: number
  /** 首个内容事件到达时刻 */
  firstContentAt?: number
  /** 流结束时刻 */
  endedAt: number
  usage?: Usage
  /** 已生成的文本（无 usage 时用于估算） */
  text: string
}

/** 粗略估算 token：中文 1 字≈1 token，其他 4 字符≈1 token */
export function estimateTokenCount(text: string): number {
  if (!text) return 0
  const cjk = (text.match(/[一-鿿぀-ヿ가-힯]/g) || []).length
  return Math.ceil(cjk + (text.length - cjk) / 4)
}

export function computeMetrics(input: TelemetryInput): MessageMetrics {
  const { startedAt, firstContentAt, endedAt, usage, text } = input
  const totalMs = Math.max(0, Math.round(endedAt - startedAt))
  const ttftMs = firstContentAt != null ? Math.max(0, Math.round(firstContentAt - startedAt)) : undefined
  // 生成阶段：首字之后到结束
  const genMs = ttftMs != null ? Math.max(0, totalMs - ttftMs) : totalMs

  let tokens: number
  let estimated: boolean
  if (usage && usage.completionTokens > 0) {
    tokens = usage.completionTokens
    estimated = false
  } else {
    tokens = estimateTokenCount(text)
    estimated = true
  }

  // 生成时长过短（<50ms）时吞吐没意义，避免除出天文数字
  const tokensPerSec = genMs >= 50 && tokens > 0 ? Number((tokens / (genMs / 1000)).toFixed(1)) : undefined

  return { ttftMs, totalMs, genMs, tokensPerSec, estimated }
}

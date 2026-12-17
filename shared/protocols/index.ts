import type { Protocol } from '../types'
import type { ProtocolAdapter } from './types'
import { anthropicAdapter } from './anthropic'
import { openaiAdapter } from './openai'

const MAP: Record<Protocol, ProtocolAdapter> = {
  openai: openaiAdapter,
  anthropic: anthropicAdapter,
}

export function getAdapter(protocol: Protocol): ProtocolAdapter {
  return MAP[protocol] ?? openaiAdapter
}

export { openaiAdapter, anthropicAdapter }
export * from './types'
export { createSSEParser } from './sse-parse'
export { formatEvent, formatEvents } from './sse-format'

// 轻量的 TTS 播放队列（模块级单例，全局唯一播放器）。
// 设计：
//   - 不放在 Pinia：播放状态不需要 SSR，也不需要跨组件深度响应，用模块级单例 + 少量 ref 即可
//   - 后端：OpenAI 兼容 /audio/speech（经服务端代理 → 流式回传字节 → blob → Audio）
//   - "边生成边播"：调用方按句 push 文本，内部顺序合成 + 顺序播放
//   - stop() 立即清空队列、中止在途请求、停止当前音频（消息被中断/新消息/手动关闭时调用）

import { ref } from 'vue'
import type { TtsSettings } from '@shared/types'

export type TtsState = 'idle' | 'loading' | 'playing'

const state = ref<TtsState>('idle')
const speakingMessageId = ref('')

let queue: string[] = []
let pumping = false
let controller: AbortController | null = null
let currentAudio: HTMLAudioElement | null = null
let generation = 0 // 每次 start/stop 自增，让在途的异步结果失效

function synthesize(text: string, tts: TtsSettings, signal: AbortSignal): Promise<Blob> {
  return fetch('/api/audio/speech', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      providerId: tts.providerId || undefined,
      model: tts.model,
      voice: tts.voice,
      input: text,
    }),
    signal,
  }).then(async (res) => {
    if (!res.ok) {
      let msg = `TTS 失败（${res.status}）`
      try {
        const j = (await res.json()) as { error?: { message?: string } }
        if (j.error?.message) msg = j.error.message
      } catch {
        // ignore
      }
      throw new Error(msg)
    }
    return await res.blob()
  })
}

function playBlob(blob: Blob, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob)
    const audio = new Audio(url)
    currentAudio = audio
    const cleanup = () => {
      URL.revokeObjectURL(url)
      audio.onended = null
      audio.onerror = null
      if (currentAudio === audio) currentAudio = null
    }
    const onAbort = () => {
      audio.pause()
      cleanup()
      reject(new DOMException('Aborted', 'AbortError'))
    }
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    audio.onended = () => {
      signal.removeEventListener('abort', onAbort)
      cleanup()
      resolve()
    }
    audio.onerror = () => {
      signal.removeEventListener('abort', onAbort)
      cleanup()
      reject(new Error('音频播放失败'))
    }
    audio.play().catch((e) => {
      signal.removeEventListener('abort', onAbort)
      cleanup()
      reject(e as Error)
    })
  })
}

/** 浏览器内置语音（没有配置 TTS 模型时的降级） */
function speakWithBrowser(text: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof speechSynthesis === 'undefined') {
      reject(new Error('当前浏览器不支持 SpeechSynthesis'))
      return
    }
    const u = new SpeechSynthesisUtterance(text)
    u.lang = /[一-鿿]/.test(text) ? 'zh-CN' : 'en-US'
    const onAbort = () => {
      speechSynthesis.cancel()
      reject(new DOMException('Aborted', 'AbortError'))
    }
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    u.onend = () => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }
    u.onerror = (e) => {
      signal.removeEventListener('abort', onAbort)
      if (e.error === 'interrupted' || e.error === 'canceled') reject(new DOMException('Aborted', 'AbortError'))
      else reject(new Error(`语音合成失败：${e.error}`))
    }
    speechSynthesis.speak(u)
  })
}

async function pump(tts: TtsSettings | null, myGen: number) {
  if (pumping) return
  pumping = true
  const signal = controller!.signal
  try {
    while (queue.length) {
      if (myGen !== generation) return
      const text = queue.shift()!
      state.value = 'loading'
      try {
        if (tts?.model) {
          const blob = await synthesize(text, tts, signal)
          if (myGen !== generation) return
          state.value = 'playing'
          await playBlob(blob, signal)
        } else {
          state.value = 'playing'
          await speakWithBrowser(text, signal)
        }
      } catch (e) {
        if ((e as Error).name === 'AbortError') return
        console.warn('[tts]', e)
      }
    }
  } finally {
    pumping = false
    if (myGen === generation) {
      state.value = 'idle'
      speakingMessageId.value = ''
    }
  }
}

export function useTtsQueue() {
  const isSpeaking = (messageId?: string) =>
    state.value !== 'idle' && (!messageId || speakingMessageId.value === messageId)

  /** 开始一次朗读会话（清空旧队列），返回 generation 句柄 */
  function start(messageId: string): number {
    stop()
    speakingMessageId.value = messageId
    controller = new AbortController()
    generation++
    state.value = 'loading'
    return generation
  }

  /** 追加一句文本（按 generation 校验，过期会话的句子直接丢弃） */
  function enqueue(text: string, tts: TtsSettings | null, myGen: number): void {
    if (myGen !== generation) return
    const t = text.trim()
    if (!t) return
    queue.push(t)
    void pump(tts, generation)
  }

  /**
   * 会话结束（流完成/被中止）：队列播完且没有新句子时，把状态归位。
   * 若一句都没入队（例如只有思考过程/代码块），pump 不会启动，这里主动复位，避免一直显示"loading"。
   */
  function finish(myGen: number): void {
    if (myGen !== generation) return
    if (!pumping && queue.length === 0) {
      state.value = 'idle'
      speakingMessageId.value = ''
      generation++
    }
  }

  /** 立即播报一条完整消息（用户点击消息上的"朗读"按钮） */
  function speakNow(messageId: string, text: string, tts: TtsSettings | null): void {
    const gen = start(messageId)
    enqueue(text, tts, gen)
  }

  function stop(): void {
    generation++
    queue = []
    controller?.abort()
    controller = null
    if (currentAudio) {
      currentAudio.pause()
      currentAudio = null
    }
    if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel()
    state.value = 'idle'
    speakingMessageId.value = ''
  }

  return { state, speakingMessageId, isSpeaking, start, enqueue, finish, speakNow, stop }
}

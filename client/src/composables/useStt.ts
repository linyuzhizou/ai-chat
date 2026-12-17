// ─────────────────────────── 语音输入 STT ───────────────────────────
// 要点：
//   - MediaRecorder 的 MIME 兼容性因浏览器而异（Chrome/Firefox 支持 webm/opus，Safari 支持 mp4）
//     按 isTypeSupported 顺序挑一个，并根据 mime 决定文件名后缀（上游按后缀判类型）
//   - 录音结束 → multipart 上传 /api/audio/transcriptions → 服务端转发上游
//   - 转写结果回填输入框，由用户确认后再发送（不自动发送）
//   - 权限被拒 / 无设备给明确提示

import { computed, onBeforeUnmount, ref } from 'vue'

const MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/ogg']

function pickMimeType(): string {
  if (typeof MediaRecorder === 'undefined') return ''
  for (const m of MIME_CANDIDATES) {
    if (MediaRecorder.isTypeSupported(m)) return m
  }
  return ''
}

function extFromMime(mime: string): string {
  if (mime.includes('webm')) return 'webm'
  if (mime.includes('mp4')) return 'mp4'
  if (mime.includes('ogg')) return 'ogg'
  return 'webm'
}

export interface SttResult {
  text: string
}

export function useStt() {
  const recording = ref(false)
  const transcribing = ref(false)
  const elapsedMs = ref(0)
  const error = ref('')

  let recorder: MediaRecorder | null = null
  let stream: MediaStream | null = null
  let chunks: Blob[] = []
  let timer: ReturnType<typeof setInterval> | null = null
  let startedAt = 0
  let mimeType = ''
  let currentModel = 'whisper-1'

  const supported = computed(() => typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia) && typeof MediaRecorder !== 'undefined')

  async function start(): Promise<void> {
    error.value = ''
    if (!supported.value) {
      error.value = '当前浏览器不支持录音（需要 HTTPS 或 localhost 环境）'
      return
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch (e) {
      const name = (e as DOMException)?.name
      if (name === 'NotAllowedError') error.value = '麦克风权限被拒绝，请在浏览器地址栏允许麦克风访问'
      else if (name === 'NotFoundError') error.value = '未找到可用的麦克风设备'
      else error.value = `无法打开麦克风：${(e as Error).message}`
      return
    }

    mimeType = pickMimeType()
    try {
      recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream)
    } catch {
      recorder = new MediaRecorder(stream)
      mimeType = recorder.mimeType || ''
    }
    chunks = []
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data)
    }
    recorder.start(250) // 每 250ms 产出一块，减少 stop 时的等待
    recording.value = true
    startedAt = Date.now()
    elapsedMs.value = 0
    timer = setInterval(() => {
      elapsedMs.value = Date.now() - startedAt
      // 安全上限：60 秒自动停止
      if (elapsedMs.value > 60_000) stopAndTranscribe({ model: currentModel })
    }, 200)
  }

  function releaseStream() {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
    stream?.getTracks().forEach(t => t.stop())
    stream = null
  }

  /** 停止录音并上传转写，返回文本（空串表示没有结果或失败，错误在 error 里） */
  async function stopAndTranscribe(opts: { model: string; providerId?: string; language?: string }): Promise<string> {
    if (opts?.model) currentModel = opts.model
    if (!recorder || recorder.state === 'inactive') return ''
    const rec = recorder
    recorder = null

    const blob = await new Promise<Blob>((resolve, reject) => {
      rec.onstop = () => {
        const type = rec.mimeType || mimeType || 'audio/webm'
        resolve(new Blob(chunks, { type }))
      }
      rec.onerror = () => reject(new Error('录音失败'))
      try {
        rec.stop()
      } catch (e) {
        reject(e)
      }
    }).catch((e) => {
      error.value = (e as Error).message
      return null
    })
    recording.value = false
    releaseStream()
    if (!blob || blob.size === 0) return ''

    transcribing.value = true
    try {
      const form = new FormData()
      const ext = extFromMime(blob.type || mimeType)
      form.append('file', blob, `recording.${ext}`)
      form.append('model', opts.model)
      if (opts.providerId) form.append('providerId', opts.providerId)
      if (opts.language) form.append('language', opts.language)

      const res = await fetch('/api/audio/transcriptions', { method: 'POST', body: form })
      const json = (await res.json()) as { text?: string; error?: { message?: string } }
      if (!res.ok || json.error) {
        error.value = json.error?.message || `转写失败（${res.status}）`
        return ''
      }
      return json.text || ''
    } catch (e) {
      error.value = `转写请求失败：${(e as Error).message}`
      return ''
    } finally {
      transcribing.value = false
    }
  }

  /** 取消录音（丢弃音频） */
  function cancel(): void {
    if (recorder) {
      recorder.onstop = null
      recorder.ondataavailable = null
      try {
        if (recorder.state !== 'inactive') recorder.stop()
      } catch {
        // ignore
      }
      recorder = null
    }
    chunks = []
    recording.value = false
    releaseStream()
  }

  onBeforeUnmount(() => {
    cancel()
  })

  return { recording, transcribing, elapsedMs, error, supported, start, stopAndTranscribe, cancel }
}

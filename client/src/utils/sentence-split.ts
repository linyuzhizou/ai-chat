// ─────────────────────────── 流式分句（TTS 用） ───────────────────────────
// 目的：边生成边朗读——不等整段回答结束，凑齐一句就送去合成。
// 要点：
//   1. 朗读前剥离 Markdown 符号 / 代码块 / 表格 / 链接 URL，否则 TTS 会念出 "# ** |" 等噪音
//   2. 用 Intl.Segmenter 按句切分（中英混排都适用），只取"已完结"的句子
//   3. 流式输入：维护未完成的尾巴，每次 push 返回本次新完成的句子数组
//   4. 代码围栏（```）内的内容不切句、不朗读；围栏没闭合前一直攒着

export interface SentenceSplitter {
  /** 输入增量文本，返回本次新完成的句子 */
  push(delta: string): string[]
  /** 流结束：把尾部剩余文本作为最后一句吐出 */
  flush(): string[]
  /** 重置（新消息/停止朗读） */
  reset(): void
}

const segmenterCache = new Map<string, Intl.Segmenter>()

function getSegmenter(locale: string): Intl.Segmenter | null {
  if (typeof Intl === 'undefined' || !('Segmenter' in Intl)) return null
  let seg = segmenterCache.get(locale)
  if (!seg) {
    seg = new Intl.Segmenter(locale, { granularity: 'sentence' })
    segmenterCache.set(locale, seg)
  }
  return seg
}

/** 去掉 Markdown 噪音，只留适合朗读的正文 */
export function stripMarkdownForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/```[\s\S]*$/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/^\s*\|.*\|\s*$/gm, m => m.replace(/\|/g, ' '))
    .replace(/^\s*[-*_]{3,}\s*$/gm, ' ')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
}

/**
 * 在 text 中从 0 开始扫描，返回第一个"可切句位置"之后的下标。
 * 规则：代码围栏内不切；[。！？!?] 或换行可切；
 * 英文句点后必须跟空白才算句末（避免 3.14 / 文件名）；末尾的 '.' 先等下一个字符。
 * 找不到可切位置返回 -1。
 */
function findCutIndex(text: string): number {
  let i = 0
  let inFence = false

  while (i < text.length) {
    if (text.startsWith('```', i)) {
      inFence = !inFence
      i += 3
      continue
    }
    if (inFence) {
      i++
      continue
    }
    const ch = text[i]!
    if (ch === '`') {
      const end = text.indexOf('`', i + 1)
      if (end === -1) return -1 // 行内代码未闭合，等更多内容
      i = end + 1
      continue
    }
    if (ch === '\n') return i + 1
    if ('。！？!?'.includes(ch)) {
      let j = i + 1
      while (j < text.length && '。！？!?"”’\')）'.includes(text[j]!)) j++
      return j
    }
    if (ch === '.') {
      const next = text[i + 1]
      if (next === undefined) return -1 // 可能只是 "3." 还没输完，等下一个字符
      if (/\s/.test(next) && !/\d/.test(text[i - 1] ?? '')) return i + 2
    }
    i++
  }
  return -1
}

export function createSentenceSplitter(opts: { locale?: string; minChars?: number } = {}): SentenceSplitter {
  const locale = opts.locale ?? 'zh-CN'
  const minChars = opts.minChars ?? 4
  const segmenter = getSegmenter(locale)
  let pending = ''

  const takeReady = (): string[] => {
    const readyParts: string[] = []
    for (;;) {
      const cut = findCutIndex(pending)
      if (cut === -1) break
      readyParts.push(pending.slice(0, cut))
      pending = pending.slice(cut)
    }
    const raw = readyParts.join('').trim()
    if (!raw) return []

    const speech = stripMarkdownForSpeech(raw).replace(/\s+/g, ' ').trim()
    if (!speech) return []

    let pieces: string[]
    if (segmenter) {
      pieces = Array.from(segmenter.segment(speech))
        .map(s => s.segment.trim())
        .filter(Boolean)
    } else {
      pieces = speech.split(/(?<=[。！？!?.])\s*/).map(s => s.trim()).filter(Boolean)
    }

    // 过短的片段并入下一句；最后剩下过短的就并进上一句
    const out: string[] = []
    let carry = ''
    for (const s of pieces) {
      const cur = (carry + s).trim()
      if (cur.length < minChars) {
        carry = cur
      } else {
        out.push(cur)
        carry = ''
      }
    }
    if (carry) {
      if (out.length) out[out.length - 1] += carry
      else if (carry.length >= 2) out.push(carry)
      else pending = carry + pending
    }
    return out
  }

  return {
    push(delta: string): string[] {
      if (!delta) return []
      pending += delta
      // 只有出现句末信号、换行或代码围栏时才尝试切句
      if (!/[。！？!?.\n`]/.test(delta)) return []
      return takeReady().filter(Boolean)
    },
    flush(): string[] {
      const rest = stripMarkdownForSpeech(pending).replace(/\s+/g, ' ').trim()
      pending = ''
      if (!rest) return []
      return rest.length >= 2 ? [rest] : []
    },
    reset() {
      pending = ''
    },
  }
}

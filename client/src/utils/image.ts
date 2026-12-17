// ─────────────────────────── 图片附件处理 ───────────────────────────
// 要点：
//   - 粘贴/拖拽/选择统一走 processImageFile
//   - 压缩：长边超过 1568px 等比缩放，JPEG 0.85（有透明通道则 webp）→ 减少 token 与请求体
//   - dataURL 比原始二进制膨胀 ~33%，发送走 JSON，所以限制张数与体积
//   - HEIC 等浏览器无法解码的格式要给出明确错误，而不是静默失败

import type { ImageAttachment } from '@shared/types'

export const MAX_IMAGES = 4
export const MAX_SOURCE_BYTES = 20 * 1024 * 1024
const MAX_EDGE = 1568
const JPEG_QUALITY = 0.85

export function estimateDataUrlBytes(dataUrl: string): number {
  const idx = dataUrl.indexOf(',')
  return idx === -1 ? dataUrl.length : Math.round((dataUrl.length - idx - 1) * 0.75)
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('读取图片失败'))
    reader.readAsDataURL(blob)
  })
}

export async function processImageFile(file: File): Promise<ImageAttachment> {
  if (!file.type.startsWith('image/')) {
    throw new Error(`不是图片文件：${file.name || file.type}`)
  }
  if (file.size > MAX_SOURCE_BYTES) {
    throw new Error(`图片过大（>${Math.round(MAX_SOURCE_BYTES / 1024 / 1024)}MB）：${file.name}`)
  }

  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    throw new Error('无法解码该图片（HEIC 等格式浏览器不支持，请先转换为 PNG/JPG）')
  }

  const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height))
  const width = Math.max(1, Math.round(bitmap.width * scale))
  const height = Math.max(1, Math.round(bitmap.height * scale))

  // 是否真的有透明像素不可靠地判断；简单起见：PNG/GIF/WebP 且未缩放时直接保留原图？
  // 为保证体积可控，统一走 canvas 重新编码：PNG 原图 → 缩放到 JPEG（透明区域变黑底不好），所以 alphabetic 格式用 webp 保透明。
  const keepAlpha = file.type === 'image/png' || file.type === 'image/webp'
  const outType = keepAlpha ? 'image/webp' : 'image/jpeg'

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建 canvas 上下文')
  ctx.drawImage(bitmap, 0, 0, width, height)
  bitmap.close?.()

  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, outType, JPEG_QUALITY))
  // 释放 canvas 位图内存
  canvas.width = 0
  canvas.height = 0
  if (!blob) throw new Error('图片压缩失败')

  // 若压缩后反而更大且未缩放，回退原图（小图场景）
  const useOriginal = scale === 1 && blob.size > file.size && file.size < 512 * 1024
  const finalBlob = useOriginal ? file : blob
  const finalType = useOriginal ? file.type : outType

  const dataUrl = await blobToDataUrl(finalBlob)
  return {
    kind: 'image',
    dataUrl,
    mediaType: finalType,
    name: file.name || `pasted-${Date.now()}.${finalType.split('/')[1] || 'png'}`,
    width,
    height,
  }
}

/** 估算一段文本的 token 数（中文 1 字≈1 token；英文 4 字符≈1 token） */
export function estimateTokens(text: string): number {
  const cjk = (text.match(/[一-鿿぀-ヿ가-힯]/g) || []).length
  const other = text.length - cjk
  return Math.ceil(cjk + other / 4)
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

import type { Request, Response, NextFunction } from 'express'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export const COOKIE_NAME = 'ai_chat_admin'

function adminPassword(): string {
  return process.env.ADMIN_PASSWORD || ''
}

/** 生成签名 token：随机数 + HMAC(密码) */
function makeToken(password: string): string {
  const nonce = randomBytes(16).toString('hex')
  const sig = createHmac('sha256', password).update(nonce).digest('hex')
  return `${nonce}.${sig}`
}

function verifyToken(token: string, password: string): boolean {
  const [nonce, sig] = token.split('.')
  if (!nonce || !sig) return false
  const expect = createHmac('sha256', password).update(nonce).digest('hex')
  const a = Buffer.from(sig)
  const b = Buffer.from(expect)
  return a.length === b.length && timingSafeEqual(a, b)
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx === -1) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    try {
      out[k] = decodeURIComponent(v)
    } catch {
      out[k] = v
    }
  }
  return out
}

export function isAdminPasswordConfigured(): boolean {
  return Boolean(adminPassword())
}

export function isAdminAuthed(req: Request): boolean {
  const password = adminPassword()
  if (!password) return true // 未配置密码时放行（启动日志会提示）
  const token = parseCookies(req.headers.cookie)[COOKIE_NAME]
  if (!token) return false
  return verifyToken(token, password)
}

export function setAdminCookie(res: Response): void {
  const password = adminPassword()
  res.setHeader('set-cookie', `${COOKIE_NAME}=${encodeURIComponent(makeToken(password))}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${60 * 60 * 12}`)
}

export function clearAdminCookie(res: Response): void {
  res.setHeader('set-cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`)
}

export function verifyAdminPassword(input: string): boolean {
  const password = adminPassword()
  if (!password) return true
  return input === password
}

/** 保护 /api/admin/*（除 login / session 外） */
export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (req.path === '/login' || req.path === '/session') {
    next()
    return
  }
  if (isAdminAuthed(req)) {
    next()
    return
  }
  res.status(401).json({ error: { code: 'unauthorized', message: '需要管理员登录', status: 401 } })
}

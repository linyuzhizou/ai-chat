import fs from 'node:fs'
import path from 'node:path'
import express from 'express'
import type { Request, Response } from 'express'
import { ZodError } from 'zod'

/** 业务错误：路由里 throw new HttpError(status, message, code)，由统一错误中间件转成 JSON */
export class HttpError extends Error {
  status: number
  code?: string
  constructor(status: number, message: string, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

/** 读 JSON 请求体（不存在时返回 {}），解析失败抛 400 */
export function readJson(req: Request): unknown {
  if (req.body === undefined) return {}
  if (typeof req.body === 'string') {
    if (!req.body.trim()) return {}
    try {
      return JSON.parse(req.body)
    } catch {
      throw new HttpError(400, '请求体不是合法的 JSON')
    }
  }
  return req.body
}

/** 用 zod 校验请求体，失败抛 400（中文拼接 issues） */
export function parseBody<T>(req: Request, schema: { parse: (v: unknown) => T }): T {
  try {
    return schema.parse(readJson(req))
  } catch (e) {
    if (e instanceof ZodError) {
      throw new HttpError(400, e.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '))
    }
    throw e
  }
}

/** 统一错误体：{ error: { code, message, status } } */
export function sendError(res: Response, status: number, message: string, code = 'error') {
  if (res.headersSent) return
  res.status(status).json({ error: { code, message, status } })
}

/** Express 5 会自动捕获 async handler 的 reject；这里统一把 HttpError / ZodError / 其他 转成 JSON */
export function errorMiddleware(err: unknown, _req: Request, res: Response, _next: unknown) {
  if (res.headersSent) {
    res.end()
    return
  }
  if (err instanceof HttpError) {
    sendError(res, err.status, err.message, err.code || 'error')
    return
  }
  if (err instanceof ZodError) {
    sendError(res, 400, err.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '), 'invalid_request')
    return
  }
  const e = err as { status?: number; statusCode?: number; message?: string; code?: string }
  // express.json 的 body 过大 / JSON 语法错误
  if (e?.status === 413 || (e as { type?: string }).type === 'entity.too.large') {
    sendError(res, 413, '请求体过大', 'payload_too_large')
    return
  }
  if (e?.status === 400) {
    sendError(res, 400, e.message || '请求格式错误', 'invalid_request')
    return
  }
  const status = e?.status || e?.statusCode || 500
  const message = e?.message || '服务器内部错误'
  console.error('[server error]', err)
  sendError(res, status, message, e?.code || 'internal_error')
}

/** 客户端是否已经断开（express 的 res.on('close') 在正常结束时 writableEnded 为 true） */
export function isClientGone(res: Response): boolean {
  return !res.writableEnded
}

// ─────────────────────────── 生产环境静态文件 ───────────────────────────

/**
 * 生产模式：托管 dist/client（Vite 构建产物），并做 SPA fallback：
 * 非 /api 的 GET 请求找不到文件时返回 index.html（由 vue-router 接管）。
 */
export function serveClient(app: import('express').Express) {
  const dist = path.resolve(process.cwd(), 'dist/client')
  if (!fs.existsSync(path.join(dist, 'index.html'))) {
    console.warn('[server] 未找到 dist/client/index.html，先执行 pnpm build')
    return
  }
  app.use((req, res, next) => {
    if (req.method === 'GET' && !req.path.startsWith('/api')) {
      // 静态资源带 hash，长缓存；入口 html 不缓存
      if (req.path.includes('.')) {
        res.setHeader('cache-control', 'public, max-age=31536000, immutable')
      }
    }
    next()
  })
  app.use(express.static(dist))
  app.get(/^\/(?!api\/).*/, (_req, res) => {
    res.setHeader('cache-control', 'no-cache')
    res.sendFile(path.join(dist, 'index.html'))
  })
}

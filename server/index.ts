import express from 'express'
import { apiRouter } from './routes/api'
import { serveClient } from './lib/http'
import { isAdminPasswordConfigured } from './lib/admin-auth'

/**
 * Express 服务端入口（独立进程，与客户端完全分离）。
 *
 * 开发模式：只提供 /api/*，客户端由 Vite 开发服务器（5173）提供，/api 由 Vite 代理到这里（3001）。
 * 生产模式：除了 /api/*，还托管 dist/client（Vite 构建产物）并做 SPA fallback。
 *
 * 启动：pnpm dev:server 或 pnpm start
 */

const PORT = Number(process.env.PORT || 3001)
const app = express()

app.set('trust proxy', true)
// 请求体上限：图片以 base64 放进 JSON，会膨胀 ~33%，默认 100kb 不够
app.use(express.json({ limit: '15mb' }))

// 简单的请求日志（流式接口只打开始，结束由 chat handler 自己打）
app.use('/api', (req, _res, next) => {
  if (!req.path.startsWith('/chat')) {
    console.log(`[api] ${req.method} ${req.originalUrl}`)
  }
  next()
})

app.use('/api', apiRouter())

if (process.env.NODE_ENV === 'production') {
  serveClient(app)
}

// 兜底错误处理（express.json 解析错误、multer 错误等发生在路由之前/之外的错误）
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const e = err as { status?: number; statusCode?: number; message?: string; code?: string; type?: string }
  if (res.headersSent) {
    res.end()
    return
  }
  if (e?.type === 'entity.too.large') {
    res.status(413).json({ error: { code: 'payload_too_large', message: '请求体过大（>15MB）', status: 413 } })
    return
  }
  if (e?.code === 'LIMIT_FILE_SIZE') {
    res.status(413).json({ error: { code: 'file_too_large', message: '文件过大', status: 413 } })
    return
  }
  const status = e?.status || e?.statusCode || 500
  console.error('[server error]', err)
  res.status(status).json({ error: { code: e?.code || 'internal_error', message: e?.message || '服务器内部错误', status } })
})

app.listen(PORT, () => {
  console.log(`\n[server] Express 已启动: http://localhost:${PORT}`)
  console.log(`[server] API 基址: http://localhost:${PORT}/api`)
  if (!isAdminPasswordConfigured()) {
    console.warn('[admin] ADMIN_PASSWORD 未设置：/api/admin/* 无需登录即可访问（仅适合本地学习）')
  }
  if (process.env.NODE_ENV !== 'production') {
    console.log('[server] 开发模式：请另开终端运行 `pnpm dev:client`，然后访问 http://localhost:5173\n')
  } else {
    console.log('[server] 生产模式：已托管 dist/client\n')
  }
})

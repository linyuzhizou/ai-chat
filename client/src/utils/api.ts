// 极简 API 客户端：替代 Nuxt 的 $fetch。
// 用法：
//   await api.get<ProviderPublic[]>('/api/providers')
//   await api.post('/api/chat', body)
//   await api.put(`/api/providers/${id}`, body)
//   await api.del(`/api/providers/${id}`)
//   await api.postForm('/api/files/parse', formData)
// 失败时抛出 ApiRequestError（含 status / message），调用方 catch 后用 e.message 即可展示。

export class ApiRequestError extends Error {
  status: number
  code?: string
  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = 'ApiRequestError'
    this.status = status
    this.code = code
  }
}

async function parseError(res: Response): Promise<ApiRequestError> {
  let message = `请求失败（HTTP ${res.status}）`
  let code: string | undefined
  try {
    const text = await res.text()
    try {
      const json = JSON.parse(text) as { error?: { message?: string; code?: string } | string; message?: string }
      if (typeof json.error === 'string') message = json.error
      else if (json.error?.message) message = json.error.message
      else if (json.message) message = json.message
      code = typeof json.error === 'object' ? json.error?.code : undefined
    } catch {
      if (text.trim()) message = text.trim().slice(0, 300)
    }
  } catch {
    // ignore
  }
  return new ApiRequestError(message, res.status, code)
}

export interface RequestOptions {
  /** URL query 参数（值为 undefined/null/'' 时忽略） */
  query?: Record<string, string | number | boolean | undefined | null>
}

function buildUrl(url: string, query?: RequestOptions['query']): string {
  if (!query) return url
  const params = new URLSearchParams()
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue
    params.set(k, String(v))
  }
  const qs = params.toString()
  if (!qs) return url
  return `${url}${url.includes('?') ? '&' : '?'}${qs}`
}

async function request<T>(method: string, url: string, body?: unknown, opts?: RequestOptions): Promise<T> {
  const init: RequestInit = { method }
  if (body instanceof FormData) {
    init.body = body // 不要手动设 content-type，浏览器会自动带 boundary
  } else if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' }
    init.body = JSON.stringify(body)
  }
  const res = await fetch(buildUrl(url, opts?.query), init)
  if (!res.ok) throw await parseError(res)
  if (res.status === 204) return undefined as T
  const text = await res.text()
  if (!text) return undefined as T
  return JSON.parse(text) as T
}

export const api = {
  get: <T>(url: string, opts?: RequestOptions) => request<T>('GET', url, undefined, opts),
  post: <T = unknown>(url: string, body?: unknown, opts?: RequestOptions) => request<T>('POST', url, body ?? {}, opts),
  put: <T = unknown>(url: string, body?: unknown, opts?: RequestOptions) => request<T>('PUT', url, body ?? {}, opts),
  del: <T = unknown>(url: string, opts?: RequestOptions) => request<T>('DELETE', url, undefined, opts),
  postForm: <T = unknown>(url: string, form: FormData) => request<T>('POST', url, form),
}

/** 从任意错误对象里取可读消息 */
export function errorMessage(e: unknown, fallback = '操作失败'): string {
  if (e instanceof Error && e.message) return e.message
  if (typeof e === 'string') return e
  return fallback
}

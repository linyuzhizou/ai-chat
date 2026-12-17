import { z } from 'zod'

export const modelInputSchema = z.object({
  id: z.string().trim().min(1, '模型名不能为空'),
  label: z.string().trim().default(''),
  capabilities: z
    .object({
      vision: z.boolean().default(false),
      reasoning: z.boolean().default(false),
      webSearch: z.boolean().default(false),
    })
    .default({ vision: false, reasoning: false, webSearch: false }),
  isDefault: z.boolean().optional(),
})

export function isValidBaseURL(v: string): boolean {
  try {
    const u = new URL(v)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    if (u.username || u.password) return false
    return true
  } catch {
    return false
  }
}

export const providerInputSchema = z.object({
  name: z.string().trim().min(1, '名称不能为空').max(60),
  protocol: z.enum(['openai', 'anthropic']),
  baseURL: z
    .string()
    .trim()
    .min(1, '网关路径不能为空')
    .refine(isValidBaseURL, '网关路径必须是 http(s):// 开头的合法 URL，且不能包含用户名密码'),
  /** 更新时留空 = 保留数据库原值 */
  apiKey: z.string().trim().default(''),
  models: z.array(modelInputSchema).default([]),
})

export type ProviderInput = z.infer<typeof providerInputSchema>

export function cleanModels(models: ProviderInput['models']) {
  return models.map(m => ({
    ...m,
    label: m.label || m.id,
    // 补齐老数据缺的字段（之前保存的模型没有 webSearch）
    capabilities: { vision: m.capabilities.vision, reasoning: m.capabilities.reasoning, webSearch: m.capabilities.webSearch },
  }))
}

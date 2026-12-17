import { ref } from 'vue'

// 极简的全局主题状态：不再需要 Nuxt 的 useState / provide / inject
export const theme = ref<'light' | 'dark'>('light')

export function applyTheme(t: 'light' | 'dark'): void {
  theme.value = t
  document.documentElement.classList.toggle('dark', t === 'dark')
  localStorage.setItem('ai-chat.theme', t)
}

export function applySavedTheme(): void {
  const saved = localStorage.getItem('ai-chat.theme') as 'light' | 'dark' | null
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches
  applyTheme(saved ?? (prefersDark ? 'dark' : 'light'))
}

export function toggleTheme(): void {
  applyTheme(theme.value === 'dark' ? 'light' : 'dark')
}

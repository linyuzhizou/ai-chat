import { createRouter, createWebHistory } from 'vue-router'

// 客户端路由（替代 Nuxt 的基于文件系统的路由）
//  - /chat        新对话
//  - /chat/:id    已有会话
//  - /admin/*     管理后台（除 login 外都包 AdminLayout）
// 视图全部懒加载：每个页面拆成独立 chunk
const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', redirect: '/chat' },
    { path: '/chat', name: 'chat', component: () => import('./views/chat/ChatView.vue'), meta: { title: '聊天' } },
    { path: '/chat/:id', name: 'chat-id', component: () => import('./views/chat/ChatView.vue'), meta: { title: '聊天' } },
    {
      path: '/admin/login',
      name: 'admin-login',
      component: () => import('./views/admin/login.vue'),
      meta: { title: '后台登录' },
    },
    {
      path: '/admin',
      component: () => import('./admin/AdminLayout.vue'),
      children: [
        { path: '', name: 'admin', component: () => import('./views/admin/index.vue'), meta: { title: '概览 · 管理后台' } },
        {
          path: 'conversations',
          name: 'admin-conversations',
          component: () => import('./views/admin/conversations.vue'),
          meta: { title: '会话记录 · 管理后台' },
        },
        {
          path: 'providers',
          name: 'admin-providers',
          component: () => import('./views/admin/providers.vue'),
          meta: { title: '模型/Provider · 管理后台' },
        },
        { path: 'logs', name: 'admin-logs', component: () => import('./views/admin/logs.vue'), meta: { title: '请求日志 · 管理后台' } },
      ],
    },
    { path: '/:pathMatch(.*)*', redirect: '/chat' },
  ],
})

router.afterEach((to) => {
  const title = typeof to.meta.title === 'string' ? to.meta.title : 'AI Chat'
  document.title = title === '聊天' ? 'AI Chat · 流式与多模态学习' : title
})

// 客户端路由守卫：未登录访问 /admin/** → 跳 /admin/login（服务端也会保护 /api/admin/*）
router.beforeEach(async (to) => {
  if (!to.path.startsWith('/admin') || to.path === '/admin/login') return true
  try {
    const res = await fetch('/api/admin/session')
    const session = (await res.json()) as { authed: boolean }
    if (!session.authed) {
      return { path: '/admin/login', query: { redirect: to.fullPath } }
    }
  } catch {
    // 网络错误时放行，由页面内 API 报错兜底
  }
  return true
})

export { router }

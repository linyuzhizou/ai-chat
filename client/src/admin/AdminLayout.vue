<script setup lang="ts">
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElContainer, ElAside, ElHeader, ElMain, ElMenu, ElMenuItem, ElButton, ElIcon } from 'element-plus'
import { DataLine, ChatDotRound, Cpu, List, Back, SwitchButton, Moon, Sunny } from '@element-plus/icons-vue'
import { theme, toggleTheme } from '@/theme'
import { api } from '@/utils/api'

const route = useRoute()
const router = useRouter()

const active = computed(() => route.path)
const pageTitle = computed(() => (typeof route.meta.title === 'string' ? route.meta.title : '管理后台'))

async function logout() {
  await api.post('/api/admin/logout').catch(() => {})
  await router.push('/admin/login')
}
</script>

<template>
  <ElContainer class="admin-layout">
    <ElAside width="220px" class="admin-aside">
      <div class="admin-brand">
        <img class="brand-logo" src="/logo.png" alt="logo" />
        <span>管理后台</span>
      </div>
      <ElMenu :default-active="active" router class="admin-menu">
        <ElMenuItem index="/admin">
          <ElIcon><DataLine /></ElIcon>
          <span>概览</span>
        </ElMenuItem>
        <ElMenuItem index="/admin/conversations">
          <ElIcon><ChatDotRound /></ElIcon>
          <span>会话记录</span>
        </ElMenuItem>
        <ElMenuItem index="/admin/providers">
          <ElIcon><Cpu /></ElIcon>
          <span>模型/Provider</span>
        </ElMenuItem>
        <ElMenuItem index="/admin/logs">
          <ElIcon><List /></ElIcon>
          <span>请求日志</span>
        </ElMenuItem>
      </ElMenu>
      <div class="admin-aside-foot">
        <ElButton text size="small" :icon="Back" @click="router.push('/chat')">返回聊天</ElButton>
        <ElButton text size="small" :icon="theme === 'dark' ? Sunny : Moon" @click="toggleTheme">
          {{ theme === 'dark' ? '浅色' : '深色' }}
        </ElButton>
        <ElButton text size="small" :icon="SwitchButton" @click="logout">退出登录</ElButton>
      </div>
    </ElAside>

    <ElContainer>
      <ElHeader class="admin-header">
        <span class="header-title">{{ pageTitle }}</span>
        <span class="muted small">数据来自本地 SQLite（data/app.db）</span>
      </ElHeader>
      <ElMain class="admin-main">
        <RouterView />
      </ElMain>
    </ElContainer>
  </ElContainer>
</template>

<style scoped>
.admin-layout {
  height: 100vh;
}

.admin-aside {
  display: flex;
  flex-direction: column;
  background: var(--panel);
  border-right: 1px solid var(--border);
  overflow: hidden;
}

.admin-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  font-weight: 600;
  font-size: 15px;
  padding: 16px 16px 10px;
}

.brand-logo {
  width: 30px;
  height: 30px;
  border-radius: 50%;
  object-fit: cover;
  object-position: center 22%;
  border: 2px solid var(--border);
  flex: 0 0 30px;
}

.admin-menu {
  flex: 1;
  border-right: none;
  background: transparent;
}

.admin-aside-foot {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 8px;
  border-top: 1px solid var(--border);
}

.admin-aside-foot :deep(.el-button + .el-button) {
  margin-left: 0;
}

.admin-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 52px;
  border-bottom: 1px solid var(--border);
  background: var(--panel);
}

.header-title {
  font-weight: 600;
  font-size: 15px;
}

.admin-main {
  background: var(--bg);
  overflow-y: auto;
}
</style>

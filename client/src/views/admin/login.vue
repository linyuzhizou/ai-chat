<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElForm, ElFormItem, ElInput, ElButton, ElCard, ElAlert } from 'element-plus'
import { api, errorMessage } from '@/utils/api'

const route = useRoute()
const router = useRouter()
const password = ref('')
const loading = ref(false)
const error = ref('')

const session = ref<{ authed: boolean; passwordConfigured: boolean } | null>(null)
onMounted(async () => {
  try {
    session.value = await api.get('/api/admin/session')
  } catch {
    session.value = { authed: false, passwordConfigured: true }
  }
})

async function submit() {
  loading.value = true
  error.value = ''
  try {
    const res = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: password.value }),
    })
    const json = (await res.json()) as { ok: boolean; message?: string }
    if (!res.ok || !json.ok) {
      error.value = json.message || '登录失败'
      return
    }
    const redirect = typeof route.query.redirect === 'string' && route.query.redirect.startsWith('/admin') ? route.query.redirect : '/admin'
    await router.push(redirect)
  } catch (e) {
    error.value = errorMessage(e, '登录失败')
  } finally {
    loading.value = false
  }
}
const notConfigured = computed(() => session.value && !session.value.passwordConfigured)
</script>

<template>
  <div class="login-page">
    <ElCard class="login-card">
      <div class="login-title">管理后台登录</div>
      <ElAlert v-if="notConfigured" type="info" :closable="false" show-icon class="mb">
        服务端未设置 <code>ADMIN_PASSWORD</code>：任何密码都可直接进入（仅适合本地学习）。
      </ElAlert>
      <ElAlert v-else-if="error" type="error" :closable="false" show-icon class="mb">{{ error }}</ElAlert>
      <ElForm @submit.prevent="submit">
        <ElFormItem label="管理员密码">
          <ElInput v-model="password" type="password" show-password placeholder="请输入 ADMIN_PASSWORD" @keyup.enter="submit" />
        </ElFormItem>
        <ElButton type="primary" :loading="loading" style="width: 100%" @click="submit">登录</ElButton>
      </ElForm>
      <div class="login-foot">
        <ElButton text size="small" @click="router.push('/chat')">返回聊天</ElButton>
      </div>
    </ElCard>
  </div>
</template>

<style scoped>
.login-page {
  height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--bg);
}

.login-card {
  width: 380px;
  max-width: 92vw;
}

.login-title {
  font-size: 18px;
  font-weight: 600;
  margin-bottom: 14px;
}

.mb {
  margin-bottom: 12px;
}

.login-foot {
  text-align: center;
  margin-top: 10px;
}
</style>

<script setup lang="ts">
import { ElConfigProvider } from 'element-plus'
import zhCn from 'element-plus/es/locale/lang/zh-cn'

// 布局由路由决定：聊天页 ChatView 自己包 ChatShell；admin 页用 AdminLayout；
// 登录页独立。这里只提供全局的 Element Plus 中文 locale。
</script>

<template>
  <ElConfigProvider :locale="zhCn">
    <RouterView />
  </ElConfigProvider>
</template>

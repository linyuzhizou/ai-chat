<script setup lang="ts">
import { computed } from 'vue'
import type { Settings } from '@shared/types'

const props = defineProps<{
  settings: Settings | null
  providerName?: string
  modelLabel?: string
}>()

const emit = defineEmits<{
  configure: []
}>()

const summary = computed(() => {
  if (!props.settings?.activeProviderId) return '未配置模型'
  return `${props.providerName || ''} / ${props.modelLabel || props.settings.activeModelId || '未选择'}`
})
</script>

<template>
  <div class="model-picker">
    <ElTag size="small" type="info" effect="plain" class="mono">{{ summary }}</ElTag>
    <ElButton size="small" @click="emit('configure')">模型</ElButton>
  </div>
</template>

<style scoped>
.model-picker {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.model-picker .el-tag {
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { ElButton, ElTooltip } from 'element-plus'
import { Microphone, Loading, Close } from '@element-plus/icons-vue'
import { useStt } from '@/composables/useStt'
import { useChatStore } from '@/stores/chat'

const emit = defineEmits<{
  transcribed: [text: string]
}>()

const store = useChatStore()
const stt = useStt()
const open = ref(false)
const pending = ref<{ model: string; providerId?: string; language?: string } | null>(null)

function effectiveSettings() {
  return {
    model: store.settings?.stt.model || 'whisper-1',
    providerId: store.settings?.stt.providerId || undefined,
    language: store.settings?.stt.language || undefined,
  }
}

async function toggle() {
  if (stt.recording.value) {
    const opts = pending.value || effectiveSettings()
    pending.value = null
    open.value = false
    const text = await stt.stopAndTranscribe(opts)
    if (text) emit('transcribed', text)
    return
  }
  pending.value = effectiveSettings()
  await stt.start()
  if (stt.recording.value) open.value = true
}

function cancel() {
  pending.value = null
  open.value = false
  stt.cancel()
}

const seconds = computed(() => (stt.elapsedMs.value / 1000).toFixed(1))
</script>

<template>
  <ElTooltip :content="stt.recording.value ? '点击停止并转写' : '语音输入（录音 → 转写为文字填入输入框）'" placement="top">
    <ElButton
      circle
      :icon="stt.transcribing.value ? Loading : Microphone"
      :loading="stt.transcribing.value"
      :type="stt.recording.value ? 'danger' : 'default'"
      @click="toggle"
    />
  </ElTooltip>

  <div v-if="open || stt.recording.value" class="rec-bar">
    <span class="rec-dot" />
    <span class="small">录音中 {{ seconds }}s</span>
    <ElButton size="small" type="primary" @click="toggle">停止并转写</ElButton>
    <ElButton size="small" text :icon="Close" @click="cancel" />
  </div>
</template>

<style scoped>
.rec-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 10px;
  border-radius: 8px;
  background: rgba(245, 108, 108, 0.08);
  border: 1px solid rgba(245, 108, 108, 0.3);
  margin-bottom: 8px;
}

.rec-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #f56c6c;
  animation: pulse 1s infinite;
}

@keyframes pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.3;
  }
}
</style>

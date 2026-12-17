<script setup lang="ts">
import { ref } from 'vue'

const props = defineProps<{
  reasoning: string
  streaming?: boolean
}>()

const open = ref(false)
</script>

<template>
  <details class="reasoning" :open="open" @toggle="open = ($event.target as HTMLDetailsElement).open">
    <summary>
      <span class="dot" />
      <span>思考过程</span>
      <span v-if="streaming" class="muted small">（思考中…）</span>
      <span v-else class="muted small">（{{ reasoning.length }} 字）</span>
    </summary>
    <div class="reasoning-body">{{ reasoning }}</div>
  </details>
</template>

<style scoped>
.reasoning {
  background: var(--reasoning-bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 6px 10px;
  margin-bottom: 8px;
  font-size: 13px;
}

summary {
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-2);
  user-select: none;
  list-style: none;
}

summary::-webkit-details-marker {
  display: none;
}

.dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--primary);
  opacity: 0.7;
}

.reasoning-body {
  margin-top: 6px;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--text-2);
  line-height: 1.65;
  max-height: 320px;
  overflow-y: auto;
}
</style>

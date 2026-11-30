<script setup lang="ts">
import { onBeforeUnmount, watch } from 'vue'
import Icon from './Icon.vue'

const props = withDefaults(defineProps<{
  message: string
  kind?: 'info' | 'success' | 'error'
  actionLabel?: string
  autoDismissMs?: number
}>(), {
  kind: 'info',
  autoDismissMs: 4200,
})

const emit = defineEmits<{ dismiss: []; action: [] }>()
let timer: ReturnType<typeof setTimeout> | undefined

function resetTimer() {
  clearTimeout(timer)
  if (!props.message || props.kind === 'error' || !props.autoDismissMs) return
  timer = setTimeout(() => emit('dismiss'), props.autoDismissMs)
}

watch(() => [props.message, props.kind], resetTimer, { immediate: true })
onBeforeUnmount(() => clearTimeout(timer))
</script>

<template>
  <Transition name="pie-toast">
    <div
      v-if="message"
      class="pie-toast"
      :class="`pie-toast-${kind}`"
      :role="kind === 'error' ? 'alert' : 'status'"
      :aria-live="kind === 'error' ? 'assertive' : 'polite'"
    >
      <Icon
        :name="kind === 'error' ? 'alert' : kind === 'success' ? 'check' : 'info'"
        :size="15"
        class="pie-toast-icon"
      />
      <span class="pie-toast-text">{{ message }}</span>
      <button v-if="actionLabel" type="button" class="pie-tonal pie-toast-action" @click="emit('action')">
        {{ actionLabel }}
      </button>
      <button type="button" class="pie-quiet pie-icon-btn pie-toast-close" aria-label="关闭提示" @click="emit('dismiss')">
        <Icon name="close" :size="14" />
      </button>
    </div>
  </Transition>
</template>

<style scoped>
.pie-toast {
  display: flex;
  align-items: center;
  gap: var(--pie-space-2);
  padding: 0.4375rem 0.625rem 0.4375rem 0.75rem;
  border-radius: var(--pie-radius-md);
  border: 1px solid var(--pie-border-strong);
  background: var(--pie-surface-elevated);
  box-shadow: var(--pie-shadow-md);
  font-size: var(--pie-text-sm);
  min-inline-size: 0;
}

.pie-toast-success {
  border-color: var(--pie-positive-border);
  background: color-mix(in srgb, var(--pie-positive-surface) 60%, var(--pie-surface-elevated));
}

.pie-toast-success .pie-toast-icon {
  color: var(--pie-positive);
}

.pie-toast-info .pie-toast-icon {
  color: var(--pie-accent-text);
}

.pie-toast-error {
  border-color: var(--pie-danger-border);
  background: color-mix(in srgb, var(--pie-danger-surface) 75%, var(--pie-surface-elevated));
}

.pie-toast-error .pie-toast-icon {
  color: var(--pie-danger);
}

.pie-toast-text {
  flex: 1 1 auto;
  min-inline-size: 0;
  overflow-wrap: anywhere;
  color: var(--pie-text);
}

button.pie-toast-action {
  min-block-size: 1.75rem;
  padding-inline: 0.5625rem;
  font-size: var(--pie-text-xs);
}

button.pie-toast-close {
  min-block-size: 1.75rem;
  min-inline-size: 1.75rem;
  padding: 0;
}

.pie-toast-enter-active,
.pie-toast-leave-active {
  transition: opacity 160ms var(--pie-ease, ease-out), transform 160ms var(--pie-ease, ease-out);
}

.pie-toast-enter-from,
.pie-toast-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}
</style>

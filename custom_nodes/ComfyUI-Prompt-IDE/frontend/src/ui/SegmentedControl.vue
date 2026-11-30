<script setup lang="ts">
import { nextTick, ref } from 'vue'
import Icon, { type IconName } from './Icon.vue'

export interface SegmentOption {
  id: string
  label: string
  icon?: IconName
  badge?: string | number
  dot?: 'warning' | 'accent' | 'positive' | 'negative'
  disabled?: boolean
}

const props = withDefaults(defineProps<{
  modelValue: string
  options: readonly SegmentOption[]
  label: string
  size?: 'sm' | 'md'
  fill?: boolean
  roleMode?: 'tablist' | 'group'
}>(), {
  size: 'md',
  fill: false,
  roleMode: 'tablist',
})

const emit = defineEmits<{ 'update:modelValue': [value: string] }>()
const listRef = ref<HTMLElement>()

async function select(id: string) {
  emit('update:modelValue', id)
  await nextTick()
  const active = listRef.value?.querySelector<HTMLElement>(`[data-segment-id="${CSS.escape(id)}"]`)
  active?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}

function onKeydown(event: KeyboardEvent, index: number) {
  const enabled = props.options.filter((opt) => !opt.disabled)
  if (!enabled.length) return
  let nextIndex = -1
  if (event.key === 'ArrowRight') nextIndex = (index + 1) % props.options.length
  else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + props.options.length) % props.options.length
  else if (event.key === 'Home') nextIndex = 0
  else if (event.key === 'End') nextIndex = props.options.length - 1
  if (nextIndex < 0) return
  event.preventDefault()
  const next = props.options[nextIndex]
  if (!next || next.disabled) return
  void select(next.id).then(() => {
    listRef.value?.querySelector<HTMLButtonElement>(`[data-segment-id="${CSS.escape(next.id)}"]`)?.focus()
  })
}
</script>

<template>
  <div
    ref="listRef"
    class="pie-segmented"
    :class="[`pie-segmented-${size}`, { 'pie-segmented-fill': fill }]"
    :role="roleMode"
    :aria-label="label"
  >
    <button
      v-for="(option, index) in options"
      :key="option.id"
      type="button"
      class="pie-segment"
      :class="{ 'pie-segment-active': modelValue === option.id }"
      :data-segment-id="option.id"
      :role="roleMode === 'tablist' ? 'tab' : undefined"
      :aria-selected="roleMode === 'tablist' ? modelValue === option.id : undefined"
      :aria-pressed="roleMode === 'group' ? modelValue === option.id : undefined"
      :tabindex="roleMode === 'tablist' ? (modelValue === option.id ? 0 : -1) : 0"
      :disabled="option.disabled"
      @click="select(option.id)"
      @keydown="onKeydown($event, index)"
    >
      <Icon v-if="option.icon" :name="option.icon" :size="size === 'sm' ? 13 : 14" />
      <span class="pie-segment-label">{{ option.label }}</span>
      <span v-if="option.badge !== undefined && option.badge !== ''" class="pie-segment-badge pie-num">{{ option.badge }}</span>
      <span v-else-if="option.dot" class="pie-segment-dot" :class="`pie-dot-${option.dot}`" aria-hidden="true" />
    </button>
  </div>
</template>

<style scoped>
.pie-segmented {
  display: inline-flex;
  align-items: center;
  gap: 0.1875rem;
  padding: 0.1875rem;
  min-inline-size: 0;
  max-inline-size: 100%;
  overflow-x: auto;
  scrollbar-width: none;
  border-radius: var(--pie-radius-md);
  background: var(--pie-well);
  border: 1px solid var(--pie-border);
}

.pie-segmented::-webkit-scrollbar {
  display: none;
}

.pie-segmented-fill {
  display: flex;
  inline-size: 100%;
}

.pie-segmented-fill > .pie-segment {
  flex: 1 1 auto;
  min-inline-size: 0;
}

button.pie-segment {
  position: relative;
  flex: 0 0 auto;
  min-block-size: 1.9375rem;
  padding: 0.25rem 0.6875rem;
  border: 1px solid transparent;
  border-radius: calc(var(--pie-radius-md) - 3px);
  background: transparent;
  color: var(--pie-text-secondary);
  font-size: var(--pie-text-sm);
  font-weight: 500;
  box-shadow: none;
}

.pie-segmented-sm button.pie-segment {
  min-block-size: 1.625rem;
  padding: 0.1875rem 0.5625rem;
  font-size: var(--pie-text-xs);
}

button.pie-segment:hover:not(:disabled):not(.pie-segment-active) {
  background: color-mix(in srgb, var(--pie-text) 5%, transparent);
  color: var(--pie-text);
}

button.pie-segment.pie-segment-active {
  background: var(--pie-surface-elevated);
  border-color: var(--pie-border-strong);
  color: var(--pie-text);
  font-weight: 600;
  box-shadow: var(--pie-shadow-sm);
}

.pie-segmented-md button.pie-segment.pie-segment-active::after {
  content: "";
  position: absolute;
  inset-inline: 0.625rem;
  inset-block-end: 0;
  border-block-end: 2px solid var(--pie-accent-fill);
  border-radius: 1px;
}

@container prompt-editor (max-width: 26rem) {
  .pie-segmented-fill > .pie-segment {
    padding-inline: 0.375rem;
    gap: 0.25rem;
    font-size: var(--pie-text-xs);
  }

  .pie-segmented-md.pie-segmented-fill > .pie-segment.pie-segment-active::after {
    inset-inline: 0.375rem;
  }
}

.pie-segment-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-inline-size: 1.125rem;
  padding-inline: 0.3125rem;
  border-radius: var(--pie-radius-pill);
  background: var(--pie-control);
  color: var(--pie-text-secondary);
  font-size: 0.6875rem;
  line-height: 1.35;
}

.pie-segment-dot {
  inline-size: 0.4375rem;
  block-size: 0.4375rem;
  border-radius: 50%;
}

.pie-dot-warning { background: var(--pie-warning-dot); }
.pie-dot-accent { background: var(--pie-accent-fill); }
.pie-dot-positive { background: var(--pie-positive-dot); }
.pie-dot-negative { background: var(--pie-negative-dot); }
</style>

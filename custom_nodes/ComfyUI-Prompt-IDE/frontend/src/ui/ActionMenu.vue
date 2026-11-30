<script setup lang="ts">
import { nextTick, ref, useId } from 'vue'
import Icon, { type IconName } from './Icon.vue'

export interface ActionMenuItem {
  id: string
  label: string
  icon?: IconName
  shortcut?: string
  disabled?: boolean
  danger?: boolean
  dividerBefore?: boolean
  checked?: boolean
}

const props = withDefaults(defineProps<{
  label: string
  icon?: IconName
  items?: ActionMenuItem[]
  align?: 'start' | 'end'
  quiet?: boolean
  tonal?: boolean
  showLabel?: boolean
  compact?: boolean
}>(), {
  items: () => [],
  align: 'end',
  quiet: true,
  tonal: false,
  showLabel: true,
  compact: false,
})

const emit = defineEmits<{
  select: [id: string]
  open: []
  close: []
}>()

const id = useId()
const popoverId = `pie-popover-${id}`
const triggerRef = ref<HTMLButtonElement>()
const popoverRef = ref<HTMLElement>()
const isOpen = ref(false)
const posStyle = ref<Record<string, string>>({})

function positionFallback() {
  const trigger = triggerRef.value
  const popover = popoverRef.value
  if (!trigger || !popover) return
  const rect = trigger.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  const popRect = popover.getBoundingClientRect()
  const width = popRect.width || 220
  const height = popRect.height || 180

  const placeTop = rect.bottom + height + 10 > vh && rect.top - height - 10 > 8
  const top = placeTop ? Math.max(8, rect.top - height - 6) : Math.min(vh - height - 8, rect.bottom + 6)
  const desiredLeft = props.align === 'end' ? rect.right - width : rect.left
  const left = Math.max(8, Math.min(vw - width - 8, desiredLeft))

  posStyle.value = {
    position: 'fixed',
    inset: 'auto',
    top: `${Math.round(top)}px`,
    left: `${Math.round(left)}px`,
    margin: '0',
    transformOrigin: `${placeTop ? 'bottom' : 'top'} ${props.align === 'end' ? 'right' : 'left'}`,
  }
}

function supportsAnchorArea() {
  return typeof CSS !== 'undefined' && CSS.supports?.('position-area', 'bottom span-left')
}

async function onToggle(event: Event) {
  const toggleEvent = event as ToggleEvent
  const opening = toggleEvent.newState === 'open'
  isOpen.value = opening
  if (opening) {
    emit('open')
    await nextTick()
    if (!supportsAnchorArea()) positionFallback()
    const first = popoverRef.value?.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled)')
    first?.focus({ preventScroll: true })
  } else {
    emit('close')
  }
}

function onBeforeToggle(event: Event) {
  const toggleEvent = event as ToggleEvent
  if (toggleEvent.newState === 'open' && !supportsAnchorArea()) {
    posStyle.value = { position: 'fixed', inset: 'auto', margin: '0', top: '-9999px', left: '-9999px' }
  }
}

function close() {
  const el = popoverRef.value as (HTMLElement & { hidePopover?: () => void }) | undefined
  el?.hidePopover?.()
  triggerRef.value?.focus({ preventScroll: true })
}

function choose(item: ActionMenuItem) {
  if (item.disabled) return
  close()
  emit('select', item.id)
}

function onPopoverKeydown(event: KeyboardEvent) {
  if (!popoverRef.value) return
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    const buttons = Array.from(popoverRef.value.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'))
    if (!buttons.length) return
    event.preventDefault()
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === 'ArrowDown'
      ? buttons[(idx + 1) % buttons.length]
      : buttons[(idx - 1 + buttons.length) % buttons.length]
    next?.focus()
  }
}

defineExpose({ close })
</script>

<template>
  <span class="pie-menu-anchor">
    <button
      ref="triggerRef"
      type="button"
      :class="[
        tonal ? 'pie-tonal' : quiet ? 'pie-quiet' : '',
        !showLabel ? 'pie-icon-btn' : '',
        compact ? 'pie-menu-compact' : '',
      ]"
      :style="{ anchorName: `--anchor-${popoverId}` }"
      :popovertarget="popoverId"
      aria-haspopup="menu"
      :aria-expanded="isOpen"
      :aria-label="label"
      :title="label"
    >
      <Icon v-if="icon" :name="icon" :size="compact ? 14 : 15" />
      <span v-if="showLabel">{{ label }}</span>
      <Icon v-else-if="!icon" name="more" :size="15" />
    </button>
    <div
      :id="popoverId"
      ref="popoverRef"
      popover="auto"
      class="pie-popover"
      :class="[align === 'start' ? 'pie-popover-start' : 'pie-popover-end']"
      :style="{ positionAnchor: `--anchor-${popoverId}`, ...posStyle }"
      role="menu"
      :aria-label="label"
      @beforetoggle="onBeforeToggle"
      @toggle="onToggle"
      @keydown="onPopoverKeydown"
    >
      <slot name="header" :close="close" />
      <template v-for="item in items" :key="item.id">
        <div v-if="item.dividerBefore" class="pie-popover-divider" role="separator" />
        <button
          type="button"
          role="menuitem"
          class="pie-popover-item"
          :class="{ 'pie-danger': item.danger }"
          :disabled="item.disabled"
          @click="choose(item)"
        >
          <Icon v-if="item.icon" :name="item.icon" :size="14" />
          <span class="pie-popover-item-label">{{ item.label }}</span>
          <Icon v-if="item.checked" name="check" :size="14" class="pie-popover-check" />
          <kbd v-else-if="item.shortcut" class="pie-popover-kbd">{{ item.shortcut }}</kbd>
        </button>
      </template>
      <slot :close="close" />
    </div>
  </span>
</template>

<style scoped>
.pie-menu-anchor {
  display: inline-flex;
  align-items: center;
  flex: none;
}

.pie-menu-compact {
  min-block-size: var(--pie-control-h-sm, 1.875rem);
  padding-inline: 0.5rem;
  font-size: var(--pie-text-sm, 0.8125rem);
}

.pie-popover {
  margin: 0;
  padding: 0.375rem;
  min-inline-size: 12.5rem;
  max-inline-size: min(24rem, calc(100vw - 1rem));
  max-block-size: min(75dvh, 32rem);
  overflow: auto;
  overscroll-behavior: contain;
  border: 1px solid var(--pie-border-strong);
  border-radius: var(--pie-radius-md);
  background: var(--pie-glass);
  backdrop-filter: blur(20px) saturate(180%);
  -webkit-backdrop-filter: blur(20px) saturate(180%);
  color: var(--pie-text);
  box-shadow: var(--pie-shadow-popover);
  display: none;
  flex-direction: column;
  gap: 0.125rem;
  inset: auto;
  position-area: bottom span-left;
  position-try-fallbacks: flip-block, flip-inline, flip-block flip-inline;
  margin-block: 0.375rem;
  transform-origin: top right;
}

.pie-popover.pie-popover-start {
  position-area: bottom span-right;
  transform-origin: top left;
}

.pie-popover:is(:popover-open, .\:popover-open) {
  display: flex;
  animation: pie-popover-fade 150ms var(--pie-ease, ease-out) both;
}

@media (prefers-reduced-motion: no-preference) {
  .pie-popover:is(:popover-open, .\:popover-open) {
    animation:
      pie-popover-grow 240ms ease-out both,
      pie-popover-fade 140ms ease-out both;
    animation-timing-function: linear(0, 0.45 15%, 1.04 42%, 0.99 68%, 1), ease-out;
  }
}

@keyframes pie-popover-grow {
  from { scale: 0.94; }
}

@keyframes pie-popover-fade {
  from { opacity: 0; }
}

.pie-popover-divider {
  block-size: 1px;
  margin: 0.25rem 0.375rem;
  background: var(--pie-border);
}

button.pie-popover-item {
  inline-size: 100%;
  min-block-size: 2rem;
  justify-content: flex-start;
  padding: 0.375rem 0.625rem;
  border-color: transparent;
  background: transparent;
  border-radius: var(--pie-radius-xs);
  font-size: var(--pie-text-sm);
  font-weight: 400;
  color: var(--pie-text);
  text-align: start;
}

button.pie-popover-item:hover:not(:disabled) {
  background: var(--pie-accent-fill);
  color: var(--pie-on-accent);
}

button.pie-popover-item.pie-danger {
  color: var(--pie-danger);
}

button.pie-popover-item.pie-danger:hover:not(:disabled) {
  background: var(--pie-danger);
  color: #ffffff;
}

.pie-popover-item-label {
  flex: 1 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pie-popover-check {
  color: var(--pie-accent-text);
}

button.pie-popover-item:hover:not(:disabled) .pie-popover-check {
  color: var(--pie-on-accent);
}

.pie-popover-kbd {
  font-family: var(--pie-font-mono);
  font-size: 0.7rem;
  color: var(--pie-text-tertiary);
  background: transparent;
  border: 0;
  padding: 0;
}

button.pie-popover-item:hover:not(:disabled) .pie-popover-kbd {
  color: rgba(255, 255, 255, 0.85);
}
</style>

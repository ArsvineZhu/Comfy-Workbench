<script setup lang="ts">
import { onMounted, ref, watch } from "vue";
import { isCompositionKey } from "./keyboard";
import { inputChange, preferredLineBreak, projectTextarea, spliceProjectedText } from "./textareaProjection";
import type { TextRange } from "../document/types";

const props = withDefaults(defineProps<{
  raw: string; label: string; locked?: boolean; singleLine?: boolean; autofocus?: boolean;
}>(), { locked: false, singleLine: false, autofocus: false });
const emit = defineEmits<{
  "raw-change": [raw: string, kind: "typing" | "boundary", typingGroup: number];
  "composition-start": []; "composition-end": [];
  "selection-change": [range: TextRange];
  accept: []; cancel: [];
}>();

const field = ref<HTMLTextAreaElement>();
let current = props.raw;
type InputSnapshot = { raw: string; selection: TextRange };
let before: InputSnapshot | null = null;
let composition: InputSnapshot | null = null;
let previousCaret: TextRange | null = null;
let typingGroup = 0;

const selection = (element: HTMLTextAreaElement): TextRange => ({ start: element.selectionStart, end: element.selectionEnd });

function writeDisplay(raw: string, caret?: number) {
  const element = field.value;
  if (!element) return;
  const value = projectTextarea(raw).value;
  if (element.value !== value) element.value = value;
  if (caret !== undefined) element.setSelectionRange(caret, caret);
}

function change(raw: string, kind: "typing" | "boundary") {
  if (raw === current) return;
  current = raw;
  emit("raw-change", raw, kind, typingGroup);
}

function resetTyping() {
  previousCaret = null;
  typingGroup++;
}

function capture(event: InputEvent) {
  const element = event.target as HTMLTextAreaElement;
  if (!composition) before = { raw: current, selection: selection(element) };
}

function fromDisplay(raw: string, element: HTMLTextAreaElement, range: TextRange, kind: "typing" | "boundary", enter = false) {
  const observed = inputChange(raw, element.value, range);
  if (!observed) return;
  const replacement = enter && observed.text === "\n" ? preferredLineBreak(raw) : observed.text;
  change(spliceProjectedText(raw, observed.range, replacement), kind);
}

function input(event: Event) {
  const element = event.target as HTMLTextAreaElement;
  const detail = event as InputEvent;
  if (composition || detail.isComposing || props.locked) return;
  const previous = before ?? { raw: current, selection: selection(element) };
  before = null;
  if (previousCaret && (previousCaret.start !== previous.selection.start || previousCaret.end !== previous.selection.end)) {
    resetTyping();
  }
  previousCaret = selection(element);
  const enter = detail.inputType === "insertLineBreak";
  fromDisplay(previous.raw, element, previous.selection, "typing", enter);
}

function start(event: CompositionEvent) {
  const element = event.target as HTMLTextAreaElement;
  composition = { raw: current, selection: selection(element) };
  before = null;
  resetTyping();
  emit("composition-start");
}

function end(event: CompositionEvent) {
  const origin = composition;
  composition = null;
  before = null;
  if (!origin || props.locked) return;
  const element = event.target as HTMLTextAreaElement;
  fromDisplay(origin.raw, element, origin.selection, "boundary");
  emit("composition-end");
}

function paste(event: ClipboardEvent) {
  if (composition || props.locked || !event.clipboardData || !field.value) return;
  event.preventDefault();
  const raw = event.clipboardData.getData("text/plain");
  const range = selection(field.value);
  resetTyping();
  change(spliceProjectedText(current, range, raw), "boundary");
  writeDisplay(current, range.start + projectTextarea(raw).value.length);
}

function keys(event: KeyboardEvent) {
  if (composition || isCompositionKey(event)) return;
  if (!props.singleLine || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  if (event.key === "Enter" || event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Enter") emit("accept");
    else emit("cancel");
  }
}

function selected(event: Event) {
  const element = event.target as HTMLTextAreaElement;
  const range = selection(element);
  const { rawBoundaries } = projectTextarea(current);
  const start = rawBoundaries[range.start];
  const end = rawBoundaries[range.end];
  if (start !== undefined && end !== undefined && !composition) emit("selection-change", { start, end });
}

watch(() => props.raw, (raw) => {
  if (!composition) {
    if (current !== raw) resetTyping();
    current = raw;
    writeDisplay(raw);
  }
});
onMounted(() => {
  writeDisplay(current);
  if (props.autofocus) field.value?.focus();
});
</script>

<template>
  <textarea ref="field" :aria-label="label" :readonly="locked" :rows="singleLine ? 1 : 4"
    spellcheck="false" @beforeinput="capture" @input="input" @compositionstart="start"
    @compositionend="end" @paste="paste" @keydown="keys" @select="selected" />
</template>
